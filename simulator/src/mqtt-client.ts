import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import type { Feeder } from "./feeder.js";
import type { CommandReply, DeviceEvent, DeviceState } from "./types.js";

export interface FeederMqttOptions {
  brokerUrl: string;
  password: string;
  caCert: Buffer | string;
  feeder: Feeder;
  keepaliveSec?: number;
  eventRetryMs?: number;
  scheduleTickMs?: number;
  reconnectPeriodMs?: number;
}

export class FeederMqttClient {
  private readonly feeder: Feeder;
  private readonly prefix: string;
  private readonly client: MqttClient;
  private readonly retryTimer: ReturnType<typeof setInterval>;
  private readonly scheduleTimer: ReturnType<typeof setInterval>;
  private connected = false;
  private closed = false;

  constructor(options: FeederMqttOptions) {
    this.feeder = options.feeder;
    const deviceId = this.feeder.deviceId;
    this.prefix = `aipap/v0/${deviceId}`;

    if (!options.brokerUrl.startsWith("mqtts://")) {
      throw new Error("AIPAP requires TLS (mqtts:// broker URL)");
    }

    const connectOptions: IClientOptions & { minVersion: "TLSv1.2" } = {
      protocolVersion: 4, // MQTT 3.1.1 (§3.1)
      clientId: deviceId,
      username: deviceId,
      password: options.password,
      clean: true,
      keepalive: Math.min(options.keepaliveSec ?? 30, 60),
      ca: options.caCert,
      rejectUnauthorized: true, // MUST verify broker certificate (§3.1)
      minVersion: "TLSv1.2",
      reconnectPeriod: options.reconnectPeriodMs ?? 1000,
      will: {
        topic: `${this.prefix}/availability`,
        payload: Buffer.from("offline", "utf8"),
        qos: 1,
        retain: true,
      },
    };
    this.client = mqtt.connect(options.brokerUrl, connectOptions);

    this.feeder.setCallbacks({
      onReply: (reply) => this.publishReply(reply),
      onState: (state) => this.publishState(state),
      onEventToSend: (event) => this.publishEvent(event),
    });

    this.client.on("connect", () => {
      this.connected = true;
      this.client.subscribe(
        [`${this.prefix}/command`, `${this.prefix}/event/ack`],
        { qos: 1 },
        (err) => {
          if (err) return;
          this.publishAvailability("online");
          this.publishDescription();
          this.publishState(this.feeder.getState());
          const oldest = this.feeder.getOldestPendingEvent();
          if (oldest) {
            this.publishEvent(oldest);
          }
        },
      );
    });

    this.client.on("close", () => {
      this.connected = false;
    });

    this.client.on("offline", () => {
      this.connected = false;
    });

    this.client.on("message", (topic, payload, packet) => {
      if (topic === `${this.prefix}/command`) {
        this.feeder.handleCommand(payload, {
          retain: Boolean(packet.retain),
          topicDeviceId: deviceId,
        });
      } else if (topic === `${this.prefix}/event/ack`) {
        this.feeder.handleEventAck(payload, deviceId);
      }
    });

    this.client.on("error", () => {
      // Handled via reconnect events; do not log credentials.
    });

    // §4.3: Re-publish the oldest unacknowledged event at least every 60s while connected.
    this.retryTimer = setInterval(() => {
      if (!this.connected || this.closed) return;
      const oldest = this.feeder.getOldestPendingEvent();
      if (oldest) {
        this.publishEvent(oldest);
      }
    }, options.eventRetryMs ?? 60_000);
    this.retryTimer.unref?.();

    // §8.4: Schedule keeps running even while disconnected from MQTT.
    this.scheduleTimer = setInterval(() => {
      if (this.closed) return;
      this.feeder.tickSchedule();
    }, options.scheduleTickMs ?? 1000);
    this.scheduleTimer.unref?.();
  }

  get isConnected(): boolean {
    return this.connected;
  }

  waitForConnect(timeoutMs = 10_000): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.client.off("connect", onConnect);
        reject(new Error("Timed out waiting for simulator MQTT connect"));
      }, timeoutMs);
      const onConnect = () => {
        clearTimeout(timer);
        resolve();
      };
      this.client.once("connect", onConnect);
    });
  }

  private publishAvailability(status: "online" | "offline"): void {
    if (!this.connected) return;
    this.client.publish(`${this.prefix}/availability`, status, { qos: 1, retain: true });
  }

  private publishDescription(): void {
    if (!this.connected) return;
    this.client.publish(
      `${this.prefix}/description`,
      JSON.stringify(this.feeder.getDescription()),
      { qos: 1, retain: true },
    );
  }

  private publishState(state: DeviceState): void {
    if (!this.connected) return;
    this.client.publish(`${this.prefix}/state`, JSON.stringify(state), { qos: 1, retain: true });
  }

  private publishEvent(event: DeviceEvent): void {
    if (!this.connected) return;
    this.client.publish(`${this.prefix}/event`, JSON.stringify(event), { qos: 1, retain: false });
  }

  private publishReply(reply: CommandReply): void {
    if (!this.connected) return;
    this.client.publish(`${this.prefix}/reply`, JSON.stringify(reply), { qos: 1, retain: false });
  }

  async close(graceful = true): Promise<void> {
    this.closed = true;
    clearInterval(this.retryTimer);
    clearInterval(this.scheduleTimer);
    this.feeder.stop();
    if (graceful && this.connected) {
      await new Promise<void>((resolve) => {
        this.client.publish(
          `${this.prefix}/availability`,
          "offline",
          { qos: 1, retain: true },
          () => resolve(),
        );
      });
    }
    await new Promise<void>((resolve) => {
      this.client.end(false, {}, () => resolve());
    });
  }
}
