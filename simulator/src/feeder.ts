import { parsePosixTz, resolveScheduledUtcMs, shiftCalendarDate, utcToLocal } from "./posix-tz.js";
import type { FeederStore } from "./storage.js";
import type {
  ActorType,
  CommandReply,
  DeviceDescription,
  DeviceEvent,
  DeviceState,
  DispenseRecord,
  EventAck,
  FailureReason,
  Fault,
  FeederDescriptionCapability,
  FeederPersistentData,
  FoodLevel,
  Reason,
  Schedule,
  ScheduleEntry,
  SkippedReason,
} from "./types.js";

const MAX_PAYLOAD_BYTES = 4096;
const MAX_EXPIRY_AHEAD_MS = 600_000; // 10 minutes (§4.4)
const ROLLING_WINDOW_MS = 24 * 3_600_000; // 24 hours (§8.2)
const SCHEDULE_SAME_ENTRY_EXEMPTION_MS = 22 * 3_600_000; // 22 hours (§8.2)
const SCHEDULE_CATCHUP_MS = 15 * 60_000; // 15 minutes (§8.4)
const SCHEDULE_MIN_GAP_MS = 3_600_000; // 1 hour between runs of one entry (§8.4)
const CLOCK_JUMP_MS = 5_000; // a larger disagreement with the monotonic timer is a jump (§8.2)
const AHEAD_AFTER_RESTART_MS = 3_600_000; // stored times further ahead are wrong (§8.2)
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const VERSION_RE = /^(\d+)\.(\d+)$/;

const ALLOWED_COMMAND_TYPES = new Set(["feeder.feed", "feeder.set_limits", "feeder.set_schedule"]);
const TOP_LEVEL_KEYS = new Set([
  "aipap_version",
  "device_id",
  "command_id",
  "type",
  "actor",
  "confirmed_by",
  "issued_at",
  "expires_at",
  "params",
]);
const ACTOR_KEYS = new Set(["type", "id", "grant_id"]);
const FEED_PARAM_KEYS = new Set(["amount_g"]);
const LIMITS_PARAM_KEYS = new Set(["portion_max_g", "daily_max_g"]);
const SCHEDULE_PARAM_KEYS = new Set(["timezone", "entries"]);
const ENTRY_KEYS = new Set(["entry_id", "time", "amount_g"]);

export function formatUtcTimestamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 19)}Z`;
}

export function parseStrictUtcTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = TIMESTAMP_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(ms)) return null;
  // Reject overflowed calendar dates such as 2026-02-30T00:00:00Z.
  if (formatUtcTimestamp(ms) !== value) return null;
  return ms;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: Set<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isGrams(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isValidActor(value: unknown, allowAssistant: boolean): value is { type: ActorType; id: string; grant_id?: string } {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ACTOR_KEYS)) return false;
  const allowedTypes = allowAssistant ? ["owner", "helper", "assistant"] : ["owner", "helper"];
  if (typeof value.type !== "string" || !allowedTypes.includes(value.type)) return false;
  if (typeof value.id !== "string" || !MESSAGE_ID_RE.test(value.id)) return false;
  if (value.type === "helper") {
    if (typeof value.grant_id !== "string" || !MESSAGE_ID_RE.test(value.grant_id)) return false;
  } else if (value.grant_id !== undefined) {
    if (typeof value.grant_id !== "string" || !MESSAGE_ID_RE.test(value.grant_id)) return false;
  }
  return true;
}

function isValidScheduleEntry(value: unknown): value is ScheduleEntry {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ENTRY_KEYS)) return false;
  if (typeof value.entry_id !== "string" || !ENTRY_ID_RE.test(value.entry_id)) return false;
  if (typeof value.time !== "string" || !TIME_RE.test(value.time)) return false;
  if (!isGrams(value.amount_g)) return false;
  return true;
}

export interface FeederCallbacks {
  onReply?: (reply: CommandReply) => void;
  onState?: (state: DeviceState) => void;
  onEventToSend?: (event: DeviceEvent) => void;
}

export interface DispenseOutcome {
  fault?: FailureReason;
  measured_g?: number;
  /** If true, simulates sudden power loss mid-dispense (leaves in_flight persisted). */
  simulatePowerLoss?: boolean;
}

export interface FeederOptions {
  deviceId: string;
  store: FeederStore;
  capability?: Partial<FeederDescriptionCapability>;
  manufacturer?: string;
  model?: string;
  firmwareVersion?: string;
  buttonAmountG?: number;
  now?: () => number;
  /** Milliseconds of a timer that cannot jump (§8.2). With a custom `now`, defaults to it. */
  monotonic?: () => number;
  clockSet?: boolean;
  /** Max unacknowledged events kept in queue (MUST be >= 100 per §4.3). */
  eventQueueCapacity?: number;
  /** Max answered command ids retained (MUST be >= 32 per §4.4). */
  commandCacheCapacity?: number;
  /** Max rolling dispense records storable (§8.2). */
  dispenseRecordCapacity?: number;
  /** Simulated motor run duration in ms; 0 completes synchronously on next microtask/timer. */
  dispenseDurationMs?: number;
  /** Optional hook to inject faults, measured weight, or power loss during dispense. */
  dispenseHook?: (ctx: {
    source: "schedule" | "command" | "button";
    rounded_g: number;
    entry_id?: string;
    command_id?: string;
  }) => DispenseOutcome | undefined;
  callbacks?: FeederCallbacks;
}

export class Feeder {
  readonly deviceId: string;
  readonly capability: FeederDescriptionCapability;
  private readonly manufacturer: string;
  private readonly model: string;
  private readonly firmwareVersion: string;
  private readonly buttonAmountG: number;
  private readonly store: FeederStore;
  private readonly nowFn: () => number;
  private readonly monotonicFn: () => number;
  /** Last point where the clock and the monotonic timer were compared. */
  private clockBase: { wallMs: number; monoMs: number } | null = null;
  private readonly eventQueueCapacity: number;
  private readonly commandCacheCapacity: number;
  private readonly dispenseRecordCapacity: number;
  private readonly dispenseDurationMs: number;
  private readonly dispenseHook?: FeederOptions["dispenseHook"];
  private callbacks: FeederCallbacks;

  private clockIsSet: boolean;
  private data: FeederPersistentData;
  private isDispensing = false;
  private executingCommandId: string | null = null;
  private activeDispenseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: FeederOptions) {
    if (!MESSAGE_ID_RE.test(options.deviceId)) {
      throw new Error(`Invalid device_id: ${options.deviceId}`);
    }
    this.deviceId = options.deviceId;
    this.store = options.store;
    this.capability = {
      step_g: options.capability?.step_g ?? 5,
      ceiling: options.capability?.ceiling ?? { portion_max_g: 60, daily_max_g: 200 },
      schedule_max_entries: options.capability?.schedule_max_entries ?? 8,
      sensing: options.capability?.sensing ?? "motor",
    };
    this.manufacturer = options.manufacturer ?? "AIPAP Simulator";
    this.model = options.model ?? "Virtual Feeder";
    this.firmwareVersion = options.firmwareVersion ?? "0.1.0";
    this.buttonAmountG = options.buttonAmountG ?? this.capability.step_g;
    this.nowFn = options.now ?? (() => Date.now());
    this.monotonicFn = options.monotonic ?? options.now ?? (() => performance.now());
    this.clockIsSet = options.clockSet ?? true;
    this.eventQueueCapacity = options.eventQueueCapacity ?? 100;
    this.commandCacheCapacity = options.commandCacheCapacity ?? 32;
    this.dispenseRecordCapacity = options.dispenseRecordCapacity ?? 128;
    this.dispenseDurationMs = options.dispenseDurationMs ?? 50;
    this.dispenseHook = options.dispenseHook;
    this.callbacks = options.callbacks ?? {};

    this.data = this.store.load();
    this.readClock();
    this.recoverInterruptedDispense();
  }

  setCallbacks(callbacks: FeederCallbacks): void {
    this.callbacks = callbacks;
  }

  setClockUnset(unset: boolean): void {
    this.clockIsSet = !unset;
    this.emitState();
  }

  setFoodLevel(level: FoodLevel): void {
    const prev = this.data.food;
    this.data.food = level;
    if ((level === "low" || level === "empty") && !this.data.food_low_reported && prev === "ok") {
      this.data.food_low_reported = true;
      this.enqueueEvent("feeder.food_low", {});
    } else if (level === "ok") {
      this.data.food_low_reported = false;
    }
    this.persist();
    this.emitState();
  }

  setFault(fault: Fault | null): void {
    this.data.fault = fault;
    this.persist();
    this.emitState();
  }

  get busy(): boolean {
    return this.isDispensing;
  }

  getDescription(): DeviceDescription {
    return {
      aipap_version: "0.2",
      device_id: this.deviceId,
      manufacturer: this.manufacturer,
      model: this.model,
      firmware: {
        name: "aipap-feeder-sim",
        version: this.firmwareVersion,
      },
      capabilities: {
        feeder: {
          step_g: this.capability.step_g,
          ceiling: { ...this.capability.ceiling },
          schedule_max_entries: this.capability.schedule_max_entries,
          sensing: this.capability.sensing,
        },
      },
    };
  }

  getUsedGrams(nowMs = this.readClock(), excludeEntryOlderThan22h?: string): number {
    if (!this.clockIsSet) {
      return this.data.dispense_records.reduce((sum, r) => sum + r.amount_g, 0);
    }
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    let total = 0;
    let previous: DispenseRecord | undefined;
    for (const rec of this.data.dispense_records) {
      // §8.2: records stamped later than current time still count.
      if (rec.at_ms > cutoff) {
        total += rec.amount_g;
        if (excludeEntryOlderThan22h && rec.entry_id === excludeEntryOlderThan22h) {
          if (!previous || rec.at_ms > previous.at_ms) previous = rec;
        }
      }
    }
    // §8.2: only the previous run of the entry is ignored, not every run of it.
    if (previous && nowMs - previous.at_ms > SCHEDULE_SAME_ENTRY_EXEMPTION_MS) {
      total -= previous.amount_g;
    }
    return total;
  }

  getState(): DeviceState {
    const nowMs = this.readClock();
    return {
      aipap_version: "0.2",
      device_id: this.deviceId,
      at: this.clockIsSet ? formatUtcTimestamp(nowMs) : null,
      clock: this.clockIsSet ? "ok" : "unset",
      events_pending: this.data.event_queue.length,
      events_dropped: this.data.events_dropped,
      feeder: {
        limits: this.data.limits ? { ...this.data.limits } : null,
        used_g: this.getUsedGrams(nowMs),
        schedule: this.data.schedule
          ? {
              timezone: this.data.schedule.timezone,
              entries: this.data.schedule.entries.map((e) => ({ ...e })),
            }
          : null,
        food: this.data.food,
        fault: this.data.fault,
      },
    };
  }

  getOldestPendingEvent(): DeviceEvent | null {
    return this.data.event_queue[0] ?? null;
  }

  getPendingEventsCount(): number {
    return this.data.event_queue.length;
  }

  /**
   * Handle an incoming MQTT event acknowledgement (§4.3).
   * Returns true if the ack cleared an event.
   */
  handleEventAck(raw: string | Buffer, topicDeviceId?: string): boolean {
    if (topicDeviceId && topicDeviceId !== this.deviceId) return false;
    const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    if (buf.length > MAX_PAYLOAD_BYTES) return false;
    let msg: unknown;
    try {
      msg = JSON.parse(buf.toString("utf8"));
    } catch {
      return false;
    }
    if (!isPlainObject(msg)) return false;
    if (msg.device_id !== this.deviceId) return false;
    if (typeof msg.seq !== "number" || !Number.isInteger(msg.seq) || msg.seq < 1) return false;

    const head = this.data.event_queue[0];
    if (!head || head.seq !== msg.seq) return false;
    this.data.event_queue.shift();
    this.persist();
    this.emitState();
    const next = this.data.event_queue[0];
    if (next) {
      this.callbacks.onEventToSend?.(next);
    }
    return true;
  }

  /**
   * Process a command message strictly following docs/DEVICES.md §4.4 and §8.3.
   * Returns the reply published immediately, `null` if ignored, or `"async"` if
   * dispensing started and the reply will be emitted via `onReply` when finished.
   */
  handleCommand(
    raw: string | Buffer,
    options: { retain?: boolean; topicDeviceId?: string } = {},
  ): CommandReply | "async" | null {
    // §4.4 step 1: ignore retained commands, >4096B, non-JSON, unusable command_id, wrong device_id
    if (options.retain) return null;
    if (options.topicDeviceId && options.topicDeviceId !== this.deviceId) return null;

    const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    if (buf.length > MAX_PAYLOAD_BYTES) return null;

    let msg: unknown;
    try {
      msg = JSON.parse(buf.toString("utf8"));
    } catch {
      return null;
    }
    if (!isPlainObject(msg)) return null;
    if (typeof msg.command_id !== "string" || !MESSAGE_ID_RE.test(msg.command_id)) return null;
    if (typeof msg.device_id !== "string" || msg.device_id !== this.deviceId) return null;

    const commandId = msg.command_id;

    // §4.4 step 2: replay stored reply for already-answered command_id; ignore executing command_id
    const cached = this.data.command_cache.find((c) => c.command_id === commandId);
    if (cached) {
      this.callbacks.onReply?.(cached.reply);
      return cached.reply;
    }
    if (this.executingCommandId === commandId) {
      return null;
    }

    const nowMs = this.readClock();

    // Helper for replying and caching (only if cache can hold it without dropping an unexpired entry).
    const reject = (reason: Reason, expiresAtMs: number): CommandReply => {
      const reply = this.buildReply(commandId, nowMs, "rejected", reason);
      if (this.ensureCommandCacheSpace(nowMs)) {
        this.cacheReply(reply, expiresAtMs, nowMs);
        this.persist();
      }
      this.callbacks.onReply?.(reply);
      return reply;
    };

    const parsedExpires = parseStrictUtcTimestamp(msg.expires_at);
    const cacheExpiresFallback = parsedExpires ?? nowMs;

    // §4.4 step 3: unknown aipap_version major or type -> unsupported
    if (typeof msg.aipap_version !== "string") {
      return reject("unsupported", cacheExpiresFallback);
    }
    const verMatch = VERSION_RE.exec(msg.aipap_version);
    if (!verMatch || verMatch[1] !== "0") {
      return reject("unsupported", cacheExpiresFallback);
    }
    if (typeof msg.type !== "string" || !ALLOWED_COMMAND_TYPES.has(msg.type)) {
      return reject("unsupported", cacheExpiresFallback);
    }

    // §4.4 step 4: actor rules
    if (isPlainObject(msg.actor)) {
      const actorType = msg.actor.type;
      if (actorType === "helper" || actorType === "assistant") {
        if (msg.type !== "feeder.feed") {
          return reject("not_allowed", cacheExpiresFallback);
        }
        if (actorType === "assistant" && (msg.confirmed_by === undefined || msg.confirmed_by === null)) {
          return reject("not_allowed", cacheExpiresFallback);
        }
      }
    }

    // §4.4 step 5: missing, unknown, or malformed fields -> invalid
    if (!hasOnlyKeys(msg, TOP_LEVEL_KEYS)) {
      return reject("invalid", cacheExpiresFallback);
    }
    if (
      msg.issued_at === undefined ||
      msg.expires_at === undefined ||
      msg.params === undefined ||
      !isValidActor(msg.actor, true)
    ) {
      return reject("invalid", cacheExpiresFallback);
    }
    if (msg.confirmed_by !== undefined && !isValidActor(msg.confirmed_by, false)) {
      return reject("invalid", cacheExpiresFallback);
    }
    if (parseStrictUtcTimestamp(msg.issued_at) === null || parsedExpires === null) {
      return reject("invalid", cacheExpiresFallback);
    }
    if (!isPlainObject(msg.params)) {
      return reject("invalid", parsedExpires);
    }

    // Validate params structure per command type.
    if (msg.type === "feeder.feed") {
      if (!hasOnlyKeys(msg.params, FEED_PARAM_KEYS) || !isGrams(msg.params.amount_g)) {
        return reject("invalid", parsedExpires);
      }
    } else if (msg.type === "feeder.set_limits") {
      if (
        !hasOnlyKeys(msg.params, LIMITS_PARAM_KEYS) ||
        !isGrams(msg.params.portion_max_g) ||
        !isGrams(msg.params.daily_max_g)
      ) {
        return reject("invalid", parsedExpires);
      }
    } else if (msg.type === "feeder.set_schedule") {
      if (
        !hasOnlyKeys(msg.params, SCHEDULE_PARAM_KEYS) ||
        typeof msg.params.timezone !== "string" ||
        msg.params.timezone.length < 3 ||
        msg.params.timezone.length > 64 ||
        !parsePosixTz(msg.params.timezone) ||
        !Array.isArray(msg.params.entries) ||
        msg.params.entries.length > 16 ||
        !msg.params.entries.every(isValidScheduleEntry)
      ) {
        return reject("invalid", parsedExpires);
      }
    }

    // §4.4 step 6: clock unset -> clock_unset
    if (!this.clockIsSet) {
      return reject("clock_unset", parsedExpires);
    }

    // §4.4 step 7: expired -> expired
    if (nowMs >= parsedExpires) {
      return reject("expired", parsedExpires);
    }

    // §4.4 step 8: expires_at more than 10 minutes ahead -> expiry_too_far
    if (parsedExpires - nowMs > MAX_EXPIRY_AHEAD_MS) {
      return reject("expiry_too_far", parsedExpires);
    }

    // §4.4 command cache capacity check: if we cannot store without dropping an
    // unexpired command_id, reject with `busy` and DO NOT store it.
    if (!this.ensureCommandCacheSpace(nowMs)) {
      const reply = this.buildReply(commandId, nowMs, "rejected", "busy");
      this.callbacks.onReply?.(reply);
      return reply;
    }

    // §4.4 step 9: command-type checks (§8.3)
    if (msg.type === "feeder.set_limits") {
      return this.handleSetLimits(
        commandId,
        parsedExpires,
        nowMs,
        msg.params.portion_max_g as number,
        msg.params.daily_max_g as number,
      );
    }
    if (msg.type === "feeder.set_schedule") {
      return this.handleSetSchedule(commandId, parsedExpires, nowMs, {
        timezone: msg.params.timezone as string,
        entries: (msg.params.entries as ScheduleEntry[]).map((e) => ({ ...e })),
      });
    }
    return this.handleFeedCommand(
      commandId,
      parsedExpires,
      nowMs,
      msg.params.amount_g as number,
      msg.actor.type,
    );
  }

  private handleSetLimits(
    commandId: string,
    expiresAtMs: number,
    nowMs: number,
    portionMaxG: number,
    dailyMaxG: number,
  ): CommandReply {
    const storeAndReply = (reply: CommandReply): CommandReply => {
      this.cacheReply(reply, expiresAtMs, nowMs);
      this.persist();
      this.callbacks.onReply?.(reply);
      return reply;
    };

    if (portionMaxG > dailyMaxG || portionMaxG < this.capability.step_g) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "invalid"));
    }
    if (
      portionMaxG > this.capability.ceiling.portion_max_g ||
      dailyMaxG > this.capability.ceiling.daily_max_g
    ) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "above_ceiling"));
    }

    this.data.limits = { portion_max_g: portionMaxG, daily_max_g: dailyMaxG };
    const queued = this.enqueueEventDeferred("config.changed", { changed: "limits", command_id: commandId }, nowMs);
    const reply = this.buildReply(commandId, nowMs, "done");
    this.cacheReply(reply, expiresAtMs, nowMs);
    this.persist();
    if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
    this.emitState();
    this.callbacks.onReply?.(reply);
    return reply;
  }

  private handleSetSchedule(
    commandId: string,
    expiresAtMs: number,
    nowMs: number,
    schedule: Schedule,
  ): CommandReply {
    const storeAndReply = (reply: CommandReply): CommandReply => {
      this.cacheReply(reply, expiresAtMs, nowMs);
      this.persist();
      this.callbacks.onReply?.(reply);
      return reply;
    };

    // §8.3 order: limits_unset, schedule_invalid, portion_limit, below_step, daily_limit
    if (!this.data.limits) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "limits_unset"));
    }
    if (schedule.entries.length > this.capability.schedule_max_entries) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "schedule_invalid"));
    }
    const seenIds = new Set<string>();
    for (const entry of schedule.entries) {
      if (seenIds.has(entry.entry_id)) {
        return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "schedule_invalid"));
      }
      seenIds.add(entry.entry_id);
    }

    const step = this.capability.step_g;
    let totalRounded = 0;
    for (const entry of schedule.entries) {
      if (entry.amount_g > this.data.limits.portion_max_g) {
        return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "portion_limit"));
      }
      const rounded = entry.amount_g - (entry.amount_g % step);
      if (rounded === 0) {
        return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "below_step"));
      }
      totalRounded += rounded;
    }
    if (totalRounded > this.data.limits.daily_max_g) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "daily_limit"));
    }

    this.data.schedule = schedule;
    this.resetScheduleProgress(nowMs);

    const queued = this.enqueueEventDeferred("config.changed", { changed: "schedule", command_id: commandId }, nowMs);
    const reply = this.buildReply(commandId, nowMs, "done");
    this.cacheReply(reply, expiresAtMs, nowMs);
    this.persist();
    if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
    this.emitState();
    this.callbacks.onReply?.(reply);
    return reply;
  }

  /** §8.4: Times that passed before the schedule was stored are ignored. */
  private resetScheduleProgress(nowMs: number): void {
    this.data.schedule_set_at_ms = nowMs;
    this.data.entry_last_run_ms = {};
  }

  private handleFeedCommand(
    commandId: string,
    expiresAtMs: number,
    nowMs: number,
    amountG: number,
    actorType: ActorType,
  ): CommandReply | "async" {
    const storeAndReply = (reply: CommandReply): CommandReply => {
      this.cacheReply(reply, expiresAtMs, nowMs);
      this.persist();
      this.callbacks.onReply?.(reply);
      return reply;
    };

    // §8.3 order: limits_unset; fault; busy (already dispensing); portion_limit; below_step; daily_limit
    if (!this.data.limits) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "limits_unset"));
    }
    if (this.data.fault !== null) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "fault"));
    }
    if (this.isDispensing) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "busy"));
    }
    if (amountG > this.data.limits.portion_max_g) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "portion_limit"));
    }
    const rounded = amountG - (amountG % this.capability.step_g);
    if (rounded === 0) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "below_step"));
    }
    const used = this.getUsedGrams(nowMs);
    if (used + rounded > this.data.limits.daily_max_g) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "daily_limit"));
    }

    // §8.2: Before the motor starts, store dispense record. If another record cannot be stored: busy.
    if (!this.ensureDispenseRecordSpace(nowMs)) {
      return storeAndReply(this.buildReply(commandId, nowMs, "rejected", "busy"));
    }

    this.startDispense({
      source: "command",
      amount_g: rounded,
      command_id: commandId,
      command_expires_at_ms: expiresAtMs,
      actor_type: actorType,
      started_at_ms: nowMs,
    });
    return "async";
  }

  /** Simulate pressing the physical button on the feeder (§8.2). */
  pressButton(): { accepted: boolean; reason?: SkippedReason } {
    if (!this.clockIsSet) return { accepted: false };
    const nowMs = this.readClock();
    if (!this.data.limits) return { accepted: false, reason: "limits_unset" };
    if (this.data.fault !== null) return { accepted: false, reason: "fault" };
    if (this.isDispensing) return { accepted: false, reason: "busy" };
    if (this.buttonAmountG > this.data.limits.portion_max_g) {
      return { accepted: false, reason: "portion_limit" };
    }
    const rounded = this.buttonAmountG - (this.buttonAmountG % this.capability.step_g);
    if (rounded === 0) return { accepted: false, reason: "below_step" };
    if (this.getUsedGrams(nowMs) + rounded > this.data.limits.daily_max_g) {
      return { accepted: false, reason: "daily_limit" };
    }
    if (!this.ensureDispenseRecordSpace(nowMs)) {
      return { accepted: false, reason: "busy" };
    }
    this.startDispense({
      source: "button",
      amount_g: rounded,
      started_at_ms: nowMs,
    });
    return { accepted: true };
  }

  /**
   * Evaluate the offline schedule at the current device time (§8.4).
   * Call periodically (e.g., every second or explicitly in tests with a fake clock).
   */
  tickSchedule(nowMs = this.readClock()): void {
    if (!this.clockIsSet || !this.data.schedule) return;
    const tz = parsePosixTz(this.data.schedule.timezone);
    if (!tz) return;

    const local = utcToLocal(tz, nowMs);
    const yesterday = shiftCalendarDate(local.year, local.month, local.day, -1);
    // The clock was corrected back by more than a day: progress stamped in the future
    // would silence the schedule until that date, so start again from now.
    const tomorrow = shiftCalendarDate(local.year, local.month, local.day, 1).date;
    if (
      (this.data.schedule_set_at_ms ?? 0) > nowMs + 24 * 3_600_000 ||
      Object.values(this.data.entry_last_run_ms).some((ms) => utcToLocal(tz, ms).date > tomorrow)
    ) {
      this.resetScheduleProgress(nowMs);
      this.persist();
    }
    const setAtMs = this.data.schedule_set_at_ms ?? -Infinity;
    const step = this.capability.step_g;

    for (const entry of this.data.schedule.entries) {
      const lastRunMs = this.data.entry_last_run_ms[entry.entry_id];
      const lastDate = lastRunMs === undefined ? null : utcToLocal(tz, lastRunMs).date;
      const [h, m] = entry.time.split(":").map(Number);

      // §8.4: Check both yesterday's and today's occurrence so meals crossing midnight
      // or missed during a multi-day outage are never silently dropped.
      const candidates = [
        {
          date: yesterday.date,
          scheduledMs: resolveScheduledUtcMs(tz, yesterday.year, yesterday.month, yesterday.day, h!, m!),
        },
        {
          date: local.date,
          scheduledMs: resolveScheduledUtcMs(tz, local.year, local.month, local.day, h!, m!),
        },
      ].filter(
        (c) =>
          c.scheduledMs <= nowMs &&
          c.scheduledMs >= setAtMs &&
          // §8.4: once per local date, and not again within an hour of the previous run.
          (lastRunMs === undefined ||
            (c.date !== lastDate && c.scheduledMs - lastRunMs >= SCHEDULE_MIN_GAP_MS)),
      );

      if (candidates.length === 0) continue;

      // Take the latest due occurrence so an outage emits at most one skipped event per entry.
      const occ = candidates[candidates.length - 1]!;
      const deltaMs = nowMs - occ.scheduledMs;

      // Determine if entry can run right now.
      const checkReason = this.checkScheduleEntryEligibility(entry, nowMs, step);

      if (deltaMs > SCHEDULE_CATCHUP_MS) {
        // Past 15-minute catch-up window: never catch up; emit feeder.skipped once per outage/date.
        this.data.entry_last_run_ms[entry.entry_id] = occ.scheduledMs;
        const reason: SkippedReason = checkReason === "busy" ? "busy" : "missed";
        const queued = this.enqueueEventDeferred("feeder.skipped", { entry_id: entry.entry_id, reason }, nowMs);
        this.persist();
        if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
        this.emitState();
        continue;
      }

      if (checkReason === "busy") {
        // Still within 15-minute catch-up window: wait until motor finishes.
        continue;
      }

      if (checkReason !== null) {
        // Blocked by limit, fault, or limits_unset: skip and report, do NOT reduce or retry.
        this.data.entry_last_run_ms[entry.entry_id] = occ.scheduledMs;
        const queued = this.enqueueEventDeferred(
          "feeder.skipped",
          { entry_id: entry.entry_id, reason: checkReason },
          nowMs,
        );
        this.persist();
        if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
        this.emitState();
        continue;
      }

      // Eligible and within catch-up window: start dispense!
      if (!this.ensureDispenseRecordSpace(nowMs)) {
        this.data.entry_last_run_ms[entry.entry_id] = occ.scheduledMs;
        const queued = this.enqueueEventDeferred("feeder.skipped", { entry_id: entry.entry_id, reason: "busy" }, nowMs);
        this.persist();
        if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
        this.emitState();
        continue;
      }

      const rounded = entry.amount_g - (entry.amount_g % step);
      this.data.entry_last_run_ms[entry.entry_id] = occ.scheduledMs;
      this.startDispense({
        source: "schedule",
        amount_g: rounded,
        entry_id: entry.entry_id,
        local_date: occ.date,
        started_at_ms: nowMs,
      });
      // Only start one dispense per tick; others wait until next tick within catch-up window.
      break;
    }
  }

  private checkScheduleEntryEligibility(
    entry: ScheduleEntry,
    nowMs: number,
    step: number,
  ): SkippedReason | null {
    if (!this.data.limits) return "limits_unset";
    if (this.data.fault !== null) return "fault";
    if (this.isDispensing) return "busy";
    if (entry.amount_g > this.data.limits.portion_max_g) return "portion_limit";
    const rounded = entry.amount_g - (entry.amount_g % step);
    if (rounded === 0) return "below_step";
    // §8.2: For a scheduled entry, ignore the previous run of that same entry if > 22h old.
    const used = this.getUsedGrams(nowMs, entry.entry_id);
    if (used + rounded > this.data.limits.daily_max_g) return "daily_limit";
    return null;
  }

  private startDispense(opts: {
    source: "schedule" | "command" | "button";
    amount_g: number;
    command_id?: string;
    command_expires_at_ms?: number;
    actor_type?: ActorType;
    entry_id?: string;
    local_date?: string;
    started_at_ms: number;
  }): void {
    this.isDispensing = true;
    this.executingCommandId = opts.command_id ?? null;

    // §4.4 & §8.2: Record command_id, dispense record, and in_flight BEFORE motor starts.
    const record: DispenseRecord = {
      at_ms: opts.started_at_ms,
      amount_g: opts.amount_g,
      source: opts.source,
      ...(opts.entry_id ? { entry_id: opts.entry_id } : {}),
    };
    this.data.dispense_records.push(record);
    this.data.in_flight = {
      source: opts.source,
      amount_g: opts.amount_g,
      started_at_ms: opts.started_at_ms,
      ...(opts.command_id ? { command_id: opts.command_id } : {}),
      ...(opts.actor_type ? { actor_type: opts.actor_type } : {}),
      ...(opts.entry_id ? { entry_id: opts.entry_id } : {}),
      ...(opts.local_date ? { local_date: opts.local_date } : {}),
    };
    this.persist();
    this.emitState();

    const finish = () => {
      this.activeDispenseTimer = null;
      const hookResult = this.dispenseHook?.({
        source: opts.source,
        rounded_g: opts.amount_g,
        entry_id: opts.entry_id,
        command_id: opts.command_id,
      });

      if (hookResult?.simulatePowerLoss) {
        // Leave in_flight persisted; simulate abrupt stop (no reply, no event yet).
        this.isDispensing = false;
        this.executingCommandId = null;
        return;
      }

      const doneAtMs = this.readClock();
      this.isDispensing = false;
      this.executingCommandId = null;
      this.data.in_flight = null;

      if (hookResult?.fault) {
        const reason = hookResult.fault;
        if (reason === "jam" || reason === "motor" || reason === "sensor") {
          this.data.fault = reason;
        } else if (reason === "empty") {
          this.data.food = "empty";
        }
        const dispensedG =
          hookResult.measured_g !== undefined ? hookResult.measured_g : null;
        const eventData: Record<string, unknown> = {
          source: opts.source,
          reason,
          dispensed_g: dispensedG,
        };
        if (opts.entry_id) eventData.entry_id = opts.entry_id;
        if (opts.command_id) eventData.command_id = opts.command_id;

        // §4.4 & §8.5: Mutate in_flight, event, and command_cache together and persist ONCE.
        const queued = this.enqueueEventDeferred("feeder.failed", eventData, doneAtMs);
        let reply: CommandReply | undefined;
        if (opts.command_id && opts.command_expires_at_ms !== undefined) {
          reply = this.buildReply(opts.command_id, doneAtMs, "failed", reason, dispensedG);
          this.cacheReply(reply, opts.command_expires_at_ms, doneAtMs, opts.started_at_ms);
        }
        this.persist();
        if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
        this.emitState();
        if (reply) this.callbacks.onReply?.(reply);
        return;
      }

      const measurement = this.capability.sensing === "weight" ? "weighed" : "calibrated";
      const dispensedG =
        measurement === "weighed" && hookResult?.measured_g !== undefined
          ? hookResult.measured_g
          : opts.amount_g;

      // §8.2: With weight sensing, record the larger of requested and measured against the limit.
      if (measurement === "weighed" && dispensedG > opts.amount_g) {
        record.amount_g = dispensedG;
      }

      const eventData: Record<string, unknown> = {
        source: opts.source,
        amount_g: dispensedG,
        measurement,
      };
      if (opts.entry_id) eventData.entry_id = opts.entry_id;
      if (opts.command_id) eventData.command_id = opts.command_id;
      if (opts.actor_type) eventData.actor_type = opts.actor_type;

      // §4.4 & §8.5: Mutate in_flight, event, and command_cache together and persist ONCE.
      const queued = this.enqueueEventDeferred("feeder.dispensed", eventData, doneAtMs);
      let reply: CommandReply | undefined;
      if (opts.command_id && opts.command_expires_at_ms !== undefined) {
        reply = this.buildReply(opts.command_id, doneAtMs, "done", undefined, dispensedG);
        this.cacheReply(reply, opts.command_expires_at_ms, doneAtMs, opts.started_at_ms);
      }
      this.persist();
      if (queued.shouldSend) this.callbacks.onEventToSend?.(queued.event);
      this.emitState();
      if (reply) this.callbacks.onReply?.(reply);
    };

    if (this.dispenseDurationMs <= 0) {
      finish();
    } else {
      this.activeDispenseTimer = setTimeout(finish, this.dispenseDurationMs);
    }
  }

  /** Wait until any active dispense timer completes (useful in tests and graceful shutdown). */
  async waitForIdle(): Promise<void> {
    while (this.isDispensing) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  stop(): void {
    if (this.activeDispenseTimer) {
      clearTimeout(this.activeDispenseTimer);
      this.activeDispenseTimer = null;
    }
  }

  /**
   * §8.2: Read the clock. While powered, a jump of the clock (a wrong NTP answer, a corrected
   * clock) is measured against the monotonic timer and stored times move with it, so that
   * their age stays the same. The first valid time after a restart has nothing to measure
   * against: stored times ahead of it are replaced.
   */
  private readClock(): number {
    const wallMs = this.nowFn();
    if (!this.clockIsSet) return wallMs;
    const monoMs = this.monotonicFn();
    if (this.clockBase) {
      const jumpMs = Math.round(wallMs - this.clockBase.wallMs - (monoMs - this.clockBase.monoMs));
      // Keep the base on small differences, so that a slow drift adds up.
      if (Math.abs(jumpMs) <= CLOCK_JUMP_MS) return wallMs;
      this.shiftStoredTimes(jumpMs);
    } else {
      this.dropFutureTimes(wallMs);
    }
    this.clockBase = { wallMs, monoMs };
    return wallMs;
  }

  private shiftStoredTimes(jumpMs: number): void {
    for (const record of this.data.dispense_records) record.at_ms += jumpMs;
    for (const cached of this.data.command_cache) {
      if (cached.held_until_ms !== undefined) cached.held_until_ms += jumpMs;
    }
    for (const entryId of Object.keys(this.data.entry_last_run_ms)) {
      this.data.entry_last_run_ms[entryId]! += jumpMs;
    }
    if (this.data.schedule_set_at_ms !== null) this.data.schedule_set_at_ms += jumpMs;
    this.persist();
  }

  /**
   * §8.2, §8.4: The clock was ahead before a restart and is right now. Stored times more than
   * an hour ahead of it would block feeding until that date.
   */
  private dropFutureTimes(nowMs: number): void {
    const ahead = (ms: number) => ms - nowMs > AHEAD_AFTER_RESTART_MS;
    let changed = false;

    const newest = Math.max(...this.data.dispense_records.map((r) => r.at_ms).filter(ahead));
    if (Number.isFinite(newest)) {
      // A record that was over when the newest one was made stays over. The others count for
      // another full window.
      this.data.dispense_records = this.data.dispense_records.filter(
        (r) => !ahead(r.at_ms) || newest - r.at_ms < ROLLING_WINDOW_MS,
      );
      for (const record of this.data.dispense_records) {
        if (ahead(record.at_ms)) record.at_ms = nowMs;
      }
      changed = true;
    }

    for (const cached of this.data.command_cache) {
      const holdMs = cached.hold_ms ?? 0;
      if (cached.held_until_ms !== undefined && ahead(cached.held_until_ms - holdMs)) {
        cached.held_until_ms = nowMs + holdMs;
        changed = true;
      }
    }

    let scheduleAhead = this.data.schedule_set_at_ms !== null && ahead(this.data.schedule_set_at_ms);
    for (const [entryId, lastRunMs] of Object.entries(this.data.entry_last_run_ms)) {
      if (ahead(lastRunMs)) {
        delete this.data.entry_last_run_ms[entryId];
        scheduleAhead = true;
      }
    }
    if (scheduleAhead) {
      this.data.schedule_set_at_ms = nowMs; // meals that passed today are not caught up
      changed = true;
    }

    if (changed) this.persist();
  }

  /**
   * §4.4: A command id is kept until its `expires_at` has passed. `held_until_ms` is the same
   * lifetime counted from receipt, so that a clock jump cannot shorten it.
   */
  private cacheReply(reply: CommandReply, expiresAtMs: number, nowMs: number, receivedAtMs = nowMs): void {
    const holdMs = Math.min(Math.max(expiresAtMs - receivedAtMs, 0), MAX_EXPIRY_AHEAD_MS);
    this.data.command_cache.push({
      command_id: reply.command_id,
      expires_at_ms: expiresAtMs,
      held_until_ms: nowMs + holdMs,
      hold_ms: holdMs,
      reply,
    });
  }

  /**
   * §8.5: If power was lost while motor was running, after restart do NOT run that
   * command or entry again. Emit feeder.failed (reason: "interrupted", dispensed_g: null)
   * and store a failed reply for the command.
   */
  private recoverInterruptedDispense(): void {
    const inFlight = this.data.in_flight;
    if (!inFlight) return;

    const nowMs = this.readClock();
    this.data.in_flight = null;
    const eventData: Record<string, unknown> = {
      source: inFlight.source,
      reason: "interrupted",
      dispensed_g: null,
    };
    if (inFlight.entry_id) eventData.entry_id = inFlight.entry_id;
    if (inFlight.command_id) eventData.command_id = inFlight.command_id;
    // §4.4 & §8.5: Persist in_flight clear, event, and failed reply atomically in one save.
    this.enqueueEventDeferred("feeder.failed", eventData, nowMs);

    if (inFlight.command_id) {
      const reply = this.buildReply(inFlight.command_id, nowMs, "failed", "interrupted", null);
      this.cacheReply(reply, nowMs + MAX_EXPIRY_AHEAD_MS, nowMs);
    }
    this.persist();
  }

  /**
   * §4.4: Evict expired command entries (oldest first) until there is room for a new entry.
   * Returns true if space is available without dropping any unexpired entry.
   */
  private ensureCommandCacheSpace(nowMs: number): boolean {
    if (this.data.command_cache.length < this.commandCacheCapacity) {
      return true;
    }
    const nextCache = [];
    let remainingToEvict = this.data.command_cache.length - this.commandCacheCapacity + 1;
    for (const entry of this.data.command_cache) {
      if (remainingToEvict > 0 && nowMs >= entry.expires_at_ms && nowMs >= (entry.held_until_ms ?? 0)) {
        remainingToEvict -= 1;
        continue;
      }
      nextCache.push(entry);
    }
    if (nextCache.length < this.commandCacheCapacity) {
      this.data.command_cache = nextCache;
      return true;
    }
    return false;
  }

  /**
   * §8.2: Evict dispense records older than 24h if needed to make room.
   * Returns true if another dispense record can be stored.
   */
  private ensureDispenseRecordSpace(nowMs: number): boolean {
    if (this.data.dispense_records.length < this.dispenseRecordCapacity) {
      return true;
    }
    const cutoff = nowMs - ROLLING_WINDOW_MS;
    this.data.dispense_records = this.data.dispense_records.filter((r) => r.at_ms > cutoff);
    return this.data.dispense_records.length < this.dispenseRecordCapacity;
  }

  private enqueueEventDeferred(
    type: DeviceEvent["type"],
    data: Record<string, unknown>,
    nowMs = this.nowFn(),
  ): { event: DeviceEvent; shouldSend: boolean } {
    const seq = this.data.next_seq;
    this.data.next_seq += 1;
    const event: DeviceEvent = {
      aipap_version: "0.2",
      device_id: this.deviceId,
      seq,
      occurred_at: this.clockIsSet ? formatUtcTimestamp(nowMs) : null,
      type,
      data,
    };

    if (this.data.event_queue.length >= this.eventQueueCapacity) {
      // §4.3: Drop oldest unacknowledged event and increment events_dropped.
      this.data.event_queue.shift();
      this.data.events_dropped += 1;
    }
    const shouldSend = this.data.event_queue.length === 0;
    this.data.event_queue.push(event);
    return { event, shouldSend };
  }

  private enqueueEvent(
    type: DeviceEvent["type"],
    data: Record<string, unknown>,
    nowMs = this.nowFn(),
  ): DeviceEvent {
    const queued = this.enqueueEventDeferred(type, data, nowMs);
    this.persist();
    // §4.3: Publish only the oldest unacknowledged event.
    if (queued.shouldSend) {
      this.callbacks.onEventToSend?.(queued.event);
    }
    return queued.event;
  }

  private buildReply(
    commandId: string,
    nowMs: number,
    status: CommandReply["status"],
    reason?: Reason,
    dispensedG?: number | null,
  ): CommandReply {
    const reply: CommandReply = {
      aipap_version: "0.2",
      device_id: this.deviceId,
      command_id: commandId,
      at: this.clockIsSet ? formatUtcTimestamp(nowMs) : null,
      status,
    };
    if (status !== "done" && reason) {
      reply.reason = reason;
    }
    if (dispensedG !== undefined) {
      reply.dispensed_g = dispensedG;
    }
    return reply;
  }

  private persist(): void {
    this.store.save(this.data);
  }

  private emitState(): void {
    this.callbacks.onState?.(this.getState());
  }
}
