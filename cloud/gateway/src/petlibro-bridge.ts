import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import { sha256Hex } from "./crypto.js";
import type { GatewayDatabase } from "./db.js";
import { formatUtcTimestamp } from "./mqtt.js";

export const PETLIBRO_BRIDGE_SOURCE = "petlibro-local";
export const BRIDGED_CONFORMANCE_LABEL = "bridged, not conformant";
/** Petlibro heartbeats arrive every 90-100 s; matches petlibro-local's 300 s watchdog. */
export const PETLIBRO_OFFLINE_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;

/**
 * Dry-grain feeder MQTT models documented in smcneece/petlibro-local (MIT)
 * docs/mqtt-protocol.md. Wet food feeders (PLAF109) are excluded because their
 * documented event shape and duration units are still marked open/beta.
 */
export const SUPPORTED_PETLIBRO_FEEDER_MODELS = ["PLAF103", "PLAF301", "PLAF108", "PLAF203"] as const;
export type PetlibroFeederModel = (typeof SUPPORTED_PETLIBRO_FEEDER_MODELS)[number];

const TOPIC_RE = /^dl\/(PLAF103|PLAF301|PLAF108|PLAF203)\/([A-Za-z0-9_-]{1,64})\/device\/(heart|event)\/post$/;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_BRIDGE_PAYLOAD_BYTES = 16_384;
const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export function derivePetlibroDeviceId(model: string, serial: string): string {
  // Opaque deterministic ID per docs/DEVICES.md §4; avoids exposing raw serial numbers.
  return `plb_${sha256Hex(`petlibro:${model}:${serial}`).slice(0, 16)}`;
}

function parseDeviceClock(rawTs: unknown, nowMs: number): { at: string | null; clock: "ok" | "unset" } {
  if (typeof rawTs !== "number" || !Number.isFinite(rawTs)) {
    return { at: null, clock: "unset" };
  }
  if (rawTs < MIN_VALID_EPOCH_MS || rawTs > nowMs + MAX_FUTURE_SKEW_MS) {
    return { at: null, clock: "unset" };
  }
  return { at: formatUtcTimestamp(rawTs), clock: "ok" };
}

function buildBridgedDescription(params: {
  deviceId: string;
  model: PetlibroFeederModel;
  firmwareVersion: string;
  hardwareVersion: string | null;
}): Record<string, unknown> {
  return {
    aipap_version: "0.2",
    device_id: params.deviceId,
    manufacturer: "Petlibro",
    model: params.model,
    firmware: {
      name: "petlibro-stock",
      version: params.firmwareVersion,
    },
    conformance: BRIDGED_CONFORMANCE_LABEL,
    bridged: true,
    read_only: true,
    bridge: {
      source: PETLIBRO_BRIDGE_SOURCE,
      transport: "mqtt-plaintext",
      tls: false,
      enforces_limits: false,
      commands_supported: false,
      hardware_tested: false,
      ...(params.hardwareVersion ? { hardware_version: params.hardwareVersion } : {}),
      note: "Read-only bridge. Plaintext MQTT on port 1883 without TLS or AIPAP device-side limit enforcement; does not conform to docs/DEVICES.md.",
    },
    capabilities: {
      feeder: {
        sensing: "none",
        units: "portions",
      },
    },
  };
}

function buildBridgedState(params: {
  deviceId: string;
  at: string | null;
  clock: "ok" | "unset";
  food: "ok" | "low" | "unknown";
}): Record<string, unknown> {
  return {
    aipap_version: "0.2",
    device_id: params.deviceId,
    conformance: BRIDGED_CONFORMANCE_LABEL,
    bridged: true,
    read_only: true,
    at: params.at,
    clock: params.clock,
    events_pending: null,
    events_dropped: null,
    feeder: {
      limits: null,
      used_g: null,
      schedule: null,
      food: params.food,
      fault: null,
    },
  };
}

export interface PetlibroBridgeOptions {
  /** Local broker URL (mqtt:// on trusted LAN or mqtts://). */
  brokerUrl: string;
  username?: string;
  password?: string;
  caCert?: Buffer | string;
  db: GatewayDatabase;
  /** Optional allowlist of feeder serial numbers. */
  allowedSerials?: string[];
  /**
   * Optional operator-calibrated grams per portion. Leave unset/null to avoid
   * inventing gram weights (events still carry `portions: actualGrainNum`).
   */
  gramsPerPortion?: number | null;
  /** Initial connect timeout for waitUntilReady() (default 20 s). */
  connectTimeoutMs?: number;
  /** Mark a bridged device offline after this much silence (default 5 min). */
  offlineAfterMs?: number;
  /** Watchdog sweep interval (default 30 s, capped relative to offlineAfterMs). */
  watchdogIntervalMs?: number;
  /** Called on every successful broker connect and subscription (including late first connect). */
  onConnected?: () => void;
  now?: () => number;
}

export interface StartPetlibroBridgeCallbacks {
  onConnected?: () => void;
  onUnreachable?: () => void;
}

/**
 * Starts the optional read-only Petlibro bridge without blocking gateway startup.
 * Never throws or leaves an unhandled rejection when the local broker is down;
 * the underlying MQTT client keeps reconnecting and subscribes once reachable.
 */
export function startPetlibroBridge(
  options: PetlibroBridgeOptions,
  callbacks: StartPetlibroBridgeCallbacks = {},
): PetlibroBridge {
  let announcedConnected = false;
  const bridge = new PetlibroBridge({
    ...options,
    onConnected: () => {
      options.onConnected?.();
      if (!announcedConnected) {
        announcedConnected = true;
        callbacks.onConnected?.();
      }
    },
  });
  bridge.waitUntilReady().catch(() => {
    callbacks.onUnreachable?.();
  });
  return bridge;
}

/**
 * Strictly read-only passive bridge for Petlibro dry-grain feeders already pointed
 * at a local MQTT broker by petlibro-local (MIT). Subscribes only to `heart/post`
 * and `event/post` and never publishes commands, ACKs, or NTP replies.
 *
 * Not tested on real Petlibro hardware.
 */
export class PetlibroBridge {
  readonly client: MqttClient;
  private readonly db: GatewayDatabase;
  private readonly allowedSerials: Set<string> | null;
  private readonly gramsPerPortion: number | null;
  private readonly offlineAfterMs: number;
  private readonly nowFn: () => number;
  private readonly watchdogTimer: ReturnType<typeof setInterval>;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private connected = false;
  private readyPromise: Promise<void>;

  constructor(options: PetlibroBridgeOptions) {
    if (!options.brokerUrl.startsWith("mqtt://") && !options.brokerUrl.startsWith("mqtts://")) {
      throw new Error("Petlibro bridge broker URL must use mqtt:// or mqtts://");
    }
    if (
      options.gramsPerPortion !== undefined &&
      options.gramsPerPortion !== null &&
      (!Number.isFinite(options.gramsPerPortion) || options.gramsPerPortion <= 0)
    ) {
      throw new Error("gramsPerPortion must be a positive finite number when set");
    }

    this.db = options.db;
    this.allowedSerials =
      options.allowedSerials && options.allowedSerials.length > 0
        ? new Set(options.allowedSerials)
        : null;
    this.gramsPerPortion = options.gramsPerPortion ?? null;
    this.offlineAfterMs = options.offlineAfterMs ?? PETLIBRO_OFFLINE_AFTER_MS;
    this.nowFn = options.now ?? (() => Date.now());

    // Immediately mark any bridged devices that went stale while the gateway was down.
    this.sweepOfflineDevices();
    const watchdogIntervalMs =
      options.watchdogIntervalMs ??
      Math.min(DEFAULT_WATCHDOG_INTERVAL_MS, Math.max(10, Math.floor(this.offlineAfterMs / 4)));
    this.watchdogTimer = setInterval(() => {
      this.sweepOfflineDevices();
    }, watchdogIntervalMs);
    this.watchdogTimer.unref();

    const connectOptions: IClientOptions = {
      protocolVersion: 4, // MQTT 3.1.1
      clientId: `aipap-petlibro-bridge-${sha256Hex(options.brokerUrl).slice(0, 8)}`,
      username: options.username || undefined,
      password: options.password || undefined,
      ca: options.caCert,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 2000,
      queueQoSZero: false,
    };

    this.client = mqtt.connect(options.brokerUrl, connectOptions);
    this.client.on("message", (topic, payload) => {
      this.handleMessage(topic, payload);
    });
    this.client.on("error", () => {
      // Avoid logging broker URLs or credentials.
    });
    this.client.on("close", () => {
      this.connected = false;
    });

    const topics = SUPPORTED_PETLIBRO_FEEDER_MODELS.flatMap((model) => [
      `dl/${model}/+/device/heart/post`,
      `dl/${model}/+/device/event/post`,
    ]);

    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        if (!settled) {
          settled = true;
          reject(new Error("Timed out connecting Petlibro bridge to local MQTT broker"));
        }
      }, connectTimeoutMs);
      this.readyTimer.unref();

      this.client.on("connect", () => {
        if (this.closed) return;
        this.connected = true;
        // Always subscribe on every connect (including late first connect and reconnects).
        this.client.subscribe(topics, { qos: 1 }, (err) => {
          if (err) {
            if (!settled) {
              settled = true;
              if (this.readyTimer) {
                clearTimeout(this.readyTimer);
                this.readyTimer = null;
              }
              reject(err);
            }
            return;
          }
          options.onConnected?.();
          if (!settled) {
            settled = true;
            if (this.readyTimer) {
              clearTimeout(this.readyTimer);
              this.readyTimer = null;
            }
            resolve();
          }
        });
      });
    });
  }

  /**
   * Marks silent bridged devices offline after offlineAfterMs without messages.
   * Only touches devices owned by this bridge (bridge_source = 'petlibro-local').
   */
  sweepOfflineDevices(): number {
    const nowMs = this.nowFn();
    const cutoffIso = formatUtcTimestamp(nowMs - this.offlineAfterMs);
    const nowIso = formatUtcTimestamp(nowMs);
    return this.db.markStaleBridgedDevicesOffline(PETLIBRO_BRIDGE_SOURCE, cutoffIso, nowIso);
  }

  get isConnected(): boolean {
    return this.connected && this.client.connected;
  }

  waitUntilReady(): Promise<void> {
    return this.readyPromise;
  }

  private handleMessage(topic: string, payload: Buffer): void {
    const match = TOPIC_RE.exec(topic);
    if (!match) return;
    const model = match[1] as PetlibroFeederModel | undefined;
    const serial = match[2];
    const channel = match[3];
    if (!model || !serial || !channel) return;
    if (this.allowedSerials && !this.allowedSerials.has(serial)) return;
    if (payload.length > MAX_BRIDGE_PAYLOAD_BYTES) return;

    let msg: Record<string, unknown>;
    try {
      const raw = JSON.parse(payload.toString("utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
      msg = raw as Record<string, unknown>;
    } catch {
      return;
    }

    // Per petlibro-local docs/mqtt-protocol.md: ignore messages carrying linkId
    // (those originate from the cloud/server side, not the feeder).
    if ("linkId" in msg && msg.linkId !== undefined && msg.linkId !== null) return;

    const cmd = msg.cmd;
    if (typeof cmd !== "string") return;

    const nowMs = this.nowFn();
    const nowIso = formatUtcTimestamp(nowMs);
    const deviceId = derivePetlibroDeviceId(model, serial);

    const active = this.db.upsertBridgedDevice(
      deviceId,
      `Petlibro ${model} (bridged)`,
      PETLIBRO_BRIDGE_SOURCE,
      nowIso,
    );
    if (!active) return;

    const device = this.db.getDevice(deviceId);
    if (!device) return;

    // Ensure bridged description/state exist immediately upon first observed message.
    const existingDesc = device.description_json
      ? (JSON.parse(device.description_json) as Record<string, unknown>)
      : null;
    const existingState = device.state_json
      ? (JSON.parse(device.state_json) as Record<string, unknown>)
      : null;

    if (!existingDesc) {
      this.db.updateDescription(
        deviceId,
        JSON.stringify(
          buildBridgedDescription({
            deviceId,
            model,
            firmwareVersion: "unknown",
            hardwareVersion: null,
          }),
        ),
        nowIso,
      );
    }

    if (channel === "heart" && cmd === "HEARTBEAT") {
      this.db.markBridgedDeviceSeen(deviceId, nowIso);
      const { at, clock } = parseDeviceClock(msg.ts, nowMs);
      const prevFood = this.readFoodState(existingState);
      this.db.updateState(
        deviceId,
        JSON.stringify(buildBridgedState({ deviceId, at, clock, food: prevFood })),
        nowIso,
      );
      return;
    }

    if (channel !== "event") return;

    if (cmd === "DEVICE_START_EVENT") {
      this.db.markBridgedDeviceSeen(deviceId, nowIso);
      const fwVersion =
        typeof msg.softwareVersion === "string" && msg.softwareVersion.trim().length > 0
          ? msg.softwareVersion.trim().slice(0, 32)
          : "unknown";
      const hwVersion =
        typeof msg.hardwareVersion === "string" && msg.hardwareVersion.trim().length > 0
          ? msg.hardwareVersion.trim().slice(0, 32)
          : null;
      this.db.updateDescription(
        deviceId,
        JSON.stringify(
          buildBridgedDescription({
            deviceId,
            model,
            firmwareVersion: fwVersion,
            hardwareVersion: hwVersion,
          }),
        ),
        nowIso,
      );
      if (!existingState) {
        const { at, clock } = parseDeviceClock(msg.ts, nowMs);
        this.db.updateState(
          deviceId,
          JSON.stringify(buildBridgedState({ deviceId, at, clock, food: "unknown" })),
          nowIso,
        );
      }
      return;
    }

    if (cmd === "ATTR_PUSH_EVENT") {
      this.db.markBridgedDeviceSeen(deviceId, nowIso);
      const prevFood = this.readFoodState(existingState);
      const nextFood =
        typeof msg.surplusGrain === "boolean"
          ? msg.surplusGrain
            ? "ok"
            : "low"
          : prevFood;
      const clockInfo =
        msg.ts !== undefined
          ? parseDeviceClock(msg.ts, nowMs)
          : {
              at: typeof existingState?.at === "string" ? existingState.at : null,
              clock: existingState?.clock === "ok" ? ("ok" as const) : ("unset" as const),
            };
      this.db.updateState(
        deviceId,
        JSON.stringify(
          buildBridgedState({ deviceId, at: clockInfo.at, clock: clockInfo.clock, food: nextFood }),
        ),
        nowIso,
      );

      // docs/DEVICES.md §4.3: emit food_low once when the condition starts.
      if (prevFood === "ok" && nextFood === "low") {
        const dedupKey =
          typeof msg.msgId === "string" && msg.msgId.length > 0
            ? `food_low:${msg.msgId}`
            : `food_low:ts:${typeof msg.ts === "number" ? msg.ts : nowIso}`;
        this.db.insertBridgedEventOnce({
          deviceId,
          dedupKey,
          occurredAt: clockInfo.at,
          type: "feeder.food_low",
          receivedAt: nowIso,
          buildPayload: (seq) => ({
            aipap_version: "0.2",
            device_id: deviceId,
            seq,
            occurred_at: clockInfo.at,
            type: "feeder.food_low",
            data: {
              bridged: true,
              conformance: BRIDGED_CONFORMANCE_LABEL,
            },
          }),
        });
      }
      return;
    }

    if (cmd === "GRAIN_OUTPUT_EVENT") {
      this.db.markBridgedDeviceSeen(deviceId, nowIso);
      // Per petlibro-local docs/mqtt-protocol.md: only finished with positive actualGrainNum
      // represents a completed dispense.
      if (msg.finished !== true) return;
      if (
        typeof msg.actualGrainNum !== "number" ||
        !Number.isFinite(msg.actualGrainNum) ||
        msg.actualGrainNum <= 0
      ) {
        return;
      }

      const { at: occurredAt } = parseDeviceClock(msg.ts, nowMs);
      const portions = msg.actualGrainNum;
      const source =
        msg.type === 1
          ? "schedule"
          : msg.type === 2
            ? "command"
            : msg.type === 3
              ? "button"
              : "unknown";
      const rawPlanId =
        msg.planId !== undefined && msg.planId !== null ? String(msg.planId) : null;
      const entryId =
        source === "schedule" && rawPlanId && ENTRY_ID_RE.test(rawPlanId) ? rawPlanId : null;

      const msgId = typeof msg.msgId === "string" && msg.msgId.length > 0 ? msg.msgId : null;
      const dedupKey = msgId
        ? `grain:${msgId}`
        : `grain:no-msg:${typeof msg.ts === "number" ? msg.ts : "null"}:${rawPlanId ?? ""}:${String(msg.type ?? "")}:${portions}`;

      const amountG =
        this.gramsPerPortion !== null
          ? Math.max(1, Math.round(portions * this.gramsPerPortion))
          : null;
      const measurement = this.gramsPerPortion !== null ? "calibrated" : null;

      this.db.insertBridgedEventOnce({
        deviceId,
        dedupKey,
        occurredAt,
        type: "feeder.dispensed",
        receivedAt: nowIso,
        buildPayload: (seq) => ({
          aipap_version: "0.2",
          device_id: deviceId,
          seq,
          occurred_at: occurredAt,
          type: "feeder.dispensed",
          data: {
            source,
            portions,
            amount_g: amountG,
            measurement,
            ...(entryId ? { entry_id: entryId } : {}),
            ...(msgId ? { source_msg_id: msgId } : {}),
            ...(source === "unknown" && msg.type !== undefined ? { petlibro_type: msg.type } : {}),
            bridged: true,
            conformance: BRIDGED_CONFORMANCE_LABEL,
          },
        }),
      });
    }
  }

  private readFoodState(state: Record<string, unknown> | null): "ok" | "low" | "unknown" {
    const feeder = state?.feeder as Record<string, unknown> | undefined;
    const food = feeder?.food;
    if (food === "ok" || food === "low" || food === "unknown") return food;
    return "unknown";
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.watchdogTimer);
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    await new Promise<void>((resolve) => {
      this.client.end(true, {}, () => resolve());
    });
  }
}
