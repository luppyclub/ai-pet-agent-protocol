import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import { MosquittoDynsecAdmin, type BrokerAdmin } from "./broker-admin.js";
import { signCareEvent, type SigningKeyPair } from "./crypto.js";
import type { GatewayDatabase } from "./db.js";
import type { DeviceSchemaValidators } from "./schemas.js";

const MAX_PAYLOAD_BYTES = 4096;
const TOPIC_RE = /^aipap\/v0\/([A-Za-z0-9_-]{8,64})\/(availability|description|state|event|reply)$/;
const PUBLISH_TIMEOUT_MS = 5000;

export class BrokerUnavailableError extends Error {
  constructor(message = "MQTT broker is unavailable") {
    super(message);
    this.name = "BrokerUnavailableError";
  }
}

export function formatUtcTimestamp(ms = Date.now()): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 19)}Z`;
}

export interface GatewayMqttOptions {
  brokerUrl: string;
  username: string;
  password: string;
  caCert: Buffer | string;
  db: GatewayDatabase;
  schemas: DeviceSchemaValidators;
  signingKey: SigningKeyPair;
  /** Optional custom BrokerAdmin (used in tests with embedded broker). */
  brokerAdmin?: BrokerAdmin;
  /** Set true when connected to Mosquitto with the Dynamic Security plugin. */
  useMosquittoDynsec?: boolean;
  now?: () => number;
}

export class GatewayMqtt {
  readonly client: MqttClient;
  readonly brokerAdmin: BrokerAdmin;
  private readonly db: GatewayDatabase;
  private readonly schemas: DeviceSchemaValidators;
  private readonly signingKey: SigningKeyPair;
  private readonly nowFn: () => number;
  private readonly useMosquittoDynsec: boolean;
  private readonly username: string;
  private connected = false;
  private readyPromise: Promise<void>;

  constructor(options: GatewayMqttOptions) {
    if (!options.brokerUrl.startsWith("mqtts://")) {
      throw new Error("Gateway requires TLS (mqtts:// broker URL)");
    }
    this.db = options.db;
    this.schemas = options.schemas;
    this.signingKey = options.signingKey;
    this.nowFn = options.now ?? (() => Date.now());
    this.useMosquittoDynsec = options.useMosquittoDynsec ?? true;
    this.username = options.username;

    const connectOptions: IClientOptions & { minVersion: "TLSv1.2" } = {
      protocolVersion: 4, // MQTT 3.1.1
      clientId: `aipap-gateway-${options.username}`,
      username: options.username,
      password: options.password,
      clean: true,
      keepalive: 30,
      ca: options.caCert,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      reconnectPeriod: 1000,
      queueQoSZero: false,
    };
    this.client = mqtt.connect(options.brokerUrl, connectOptions);

    this.brokerAdmin = options.brokerAdmin ?? new MosquittoDynsecAdmin(this.client);

    this.client.on("message", (topic, payload) => {
      this.handleMessage(topic, payload);
    });

    this.client.on("error", () => {
      // Avoid logging connection options or credentials.
    });

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let roleVerified = !(this.useMosquittoDynsec && this.brokerAdmin instanceof MosquittoDynsecAdmin);
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error("Timed out connecting gateway to MQTT broker"));
        }
      }, 20_000);

      this.client.on("connect", async () => {
        try {
          this.connected = true;
          if (!roleVerified && this.brokerAdmin instanceof MosquittoDynsecAdmin) {
            const roleActive = await this.brokerAdmin.ensureGatewayRole(this.username);
            if (!roleActive) {
              // Mosquitto disconnects this client after addClientRole; wait for reconnect.
              return;
            }
            roleVerified = true;
          }
          await new Promise<void>((res, rej) => {
            this.client.subscribe(
              [
                "aipap/v0/+/availability",
                "aipap/v0/+/description",
                "aipap/v0/+/state",
                "aipap/v0/+/event",
                "aipap/v0/+/reply",
              ],
              { qos: 1 },
              (err) => {
                if (err) rej(err);
                else res();
              },
            );
          });
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        }
      });
    });

    this.client.on("close", () => {
      this.connected = false;
    });
  }

  get isConnected(): boolean {
    return this.connected && this.client.connected;
  }

  waitUntilReady(): Promise<void> {
    return this.readyPromise;
  }

  private cancelUnsentPublish(messageId: number): void {
    this.client.removeOutgoingMessage(messageId);
    const queue = this.client.queue as Array<{ packet?: { messageId?: number } }> | undefined;
    if (Array.isArray(queue)) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i]?.packet?.messageId === messageId) {
          queue.splice(i, 1);
        }
      }
    }
  }

  async publishCommand(command: Record<string, unknown>, timeoutMs = PUBLISH_TIMEOUT_MS): Promise<void> {
    const deviceId = command.device_id as string;
    const targetDevice = this.db.getDevice(deviceId);
    if (targetDevice && targetDevice.bridge_source !== null) {
      throw new Error("Refusing to publish command to a read-only bridged device (not conformant)");
    }
    if (!this.schemas.command(command)) {
      throw new Error("Refusing to publish command that fails JSON Schema validation");
    }
    const payload = JSON.stringify(command);
    if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
      throw new Error("Command payload exceeds 4096 bytes");
    }
    if (!this.isConnected) {
      throw new BrokerUnavailableError();
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let messageId = -1;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.client.off("close", onClose);
        if (messageId >= 0) {
          this.cancelUnsentPublish(messageId);
        }
        reject(err);
      };

      const onClose = () => {
        fail(new BrokerUnavailableError("MQTT broker connection closed before command was acknowledged"));
      };

      const timer = setTimeout(() => {
        fail(new BrokerUnavailableError("Timed out publishing command to MQTT broker"));
      }, timeoutMs);

      this.client.once("close", onClose);

      this.client.publish(`aipap/v0/${deviceId}/command`, payload, { qos: 1, retain: false }, (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.client.off("close", onClose);
        if (err) reject(new BrokerUnavailableError(err.message));
        else resolve();
      });
      messageId = this.client.getLastMessageId();
    });
  }

  private handleMessage(topic: string, payload: Buffer): void {
    const match = TOPIC_RE.exec(topic);
    if (!match) return;
    const [, topicDeviceId, suffix] = match;
    if (!topicDeviceId || !suffix) return;
    if (payload.length > MAX_PAYLOAD_BYTES) return;

    const device = this.db.getDevice(topicDeviceId);
    if (!device) return;

    const nowIso = formatUtcTimestamp(this.nowFn());

    if (suffix === "availability") {
      const text = payload.toString("utf8").trim();
      if (text === "online" || text === "offline") {
        this.db.updateAvailability(topicDeviceId, text, nowIso);
      }
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(payload.toString("utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    // §4: Ignore message whose device_id differs from the one in the topic.
    if (parsed.device_id !== topicDeviceId) return;

    if (suffix === "description") {
      if (!this.schemas.description(parsed)) return;
      this.db.updateDescription(topicDeviceId, JSON.stringify(parsed), nowIso);
      return;
    }

    if (suffix === "state") {
      if (!this.schemas.state(parsed)) return;
      this.db.updateState(topicDeviceId, JSON.stringify(parsed), nowIso);
      return;
    }

    if (suffix === "reply") {
      if (!this.schemas.reply(parsed)) return;
      const commandId = parsed.command_id as string;
      this.db.saveCommandReply(topicDeviceId, commandId, JSON.stringify(parsed), nowIso);
      return;
    }

    if (suffix === "event") {
      if (!this.schemas.event(parsed)) return;
      const seq = parsed.seq as number;
      const occurredAt = (parsed.occurred_at as string | null) ?? null;
      const eventType = parsed.type as string;

      // §4.3 & §10: Store event and derived care event atomically BEFORE sending ack;
      // acknowledge duplicate deliveries too.
      const careEvent =
        eventType === "feeder.dispensed" && occurredAt
          ? this.buildCareEvent(topicDeviceId, seq, occurredAt, parsed, nowIso)
          : null;

      this.db.insertEventWithCareEvent(
        {
          deviceId: topicDeviceId,
          seq,
          occurredAt,
          type: eventType,
          payloadJson: JSON.stringify(parsed),
          receivedAt: nowIso,
        },
        careEvent,
      );

      const ack = {
        aipap_version: "0.2",
        device_id: topicDeviceId,
        seq,
      };
      this.client.publish(
        `aipap/v0/${topicDeviceId}/event/ack`,
        JSON.stringify(ack),
        { qos: 1, retain: false },
      );
    }
  }

  /**
   * §10: Build a signed `feeding` care event when exactly one pet is assigned to the device.
   */
  private buildCareEvent(
    deviceId: string,
    seq: number,
    occurredAt: string,
    deviceEvent: Record<string, unknown>,
    nowIso: string,
  ): {
    eventId: string;
    deviceId: string;
    petId: string;
    occurredAt: string;
    payloadJson: string;
    createdAt: string;
  } | null {
    const device = this.db.getDevice(deviceId);
    if (!device) return null;
    let petIds: string[];
    try {
      petIds = JSON.parse(device.pet_ids_json) as string[];
    } catch {
      return null;
    }
    if (petIds.length !== 1 || !petIds[0]) return null;

    const data = deviceEvent.data as Record<string, unknown>;
    const payload: Record<string, unknown> = {
      observation: "food_dispensed",
      source: data.source,
      amount_g: data.amount_g,
      measurement: data.measurement,
    };
    if (data.command_id !== undefined) payload.command_id = data.command_id;
    if (data.actor_type !== undefined) payload.actor_type = data.actor_type;

    const unsignedEvent: Record<string, unknown> = {
      event_id: `dev:${deviceId}:${seq}`,
      pet_id: petIds[0],
      type: "feeding",
      occurred_at: occurredAt,
      duration_minutes: 0,
      author: {
        role: "device",
        id: deviceId,
        kid: this.signingKey.kid,
      },
      payload,
    };

    const signature = signCareEvent(unsignedEvent, this.signingKey);
    const fullEvent: Record<string, unknown> = { ...unsignedEvent, signature };
    if (!this.schemas.careEvent(fullEvent)) return null;

    return {
      eventId: fullEvent.event_id as string,
      deviceId,
      petId: petIds[0],
      occurredAt,
      payloadJson: JSON.stringify(fullEvent),
      createdAt: nowIso,
    };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.client.end(false, {}, () => resolve());
    });
  }
}
