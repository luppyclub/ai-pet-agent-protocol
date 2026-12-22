export type Sensing = "none" | "motor" | "weight";
export type FoodLevel = "ok" | "low" | "empty" | "unknown";
export type Fault = "jam" | "motor" | "sensor";
export type ClockStatus = "ok" | "unset";
export type ActorType = "owner" | "helper" | "assistant";
export type CommandType = "feeder.feed" | "feeder.set_limits" | "feeder.set_schedule";
export type ReplyStatus = "done" | "rejected" | "failed";

export type RejectionReason =
  | "invalid"
  | "unsupported"
  | "not_allowed"
  | "clock_unset"
  | "expired"
  | "expiry_too_far"
  | "limits_unset"
  | "fault"
  | "busy"
  | "below_step"
  | "portion_limit"
  | "daily_limit"
  | "above_ceiling"
  | "schedule_invalid";

export type FailureReason = "jam" | "motor" | "empty" | "sensor" | "interrupted";
export type Reason = RejectionReason | FailureReason;

export type SkippedReason =
  | "missed"
  | "limits_unset"
  | "fault"
  | "busy"
  | "below_step"
  | "portion_limit"
  | "daily_limit";

export interface Limits {
  portion_max_g: number;
  daily_max_g: number;
}

export interface ScheduleEntry {
  entry_id: string;
  time: string; // HH:MM
  amount_g: number;
}

export interface Schedule {
  timezone: string;
  entries: ScheduleEntry[];
}

export interface FeederDescriptionCapability {
  step_g: number;
  ceiling: Limits;
  schedule_max_entries: number;
  sensing: Sensing;
}

export interface DeviceDescription {
  aipap_version: "0.2";
  device_id: string;
  manufacturer?: string;
  model?: string;
  firmware: {
    name: string;
    version: string;
  };
  capabilities: {
    feeder: FeederDescriptionCapability;
  };
}

export interface FeederState {
  limits: Limits | null;
  used_g: number;
  schedule: Schedule | null;
  food: FoodLevel;
  fault: Fault | null;
}

export interface DeviceState {
  aipap_version: "0.2";
  device_id: string;
  at: string | null;
  clock: ClockStatus;
  events_pending: number;
  events_dropped: number;
  feeder: FeederState;
}

export interface DeviceEvent {
  aipap_version: "0.2";
  device_id: string;
  seq: number;
  occurred_at: string | null;
  type:
    | "feeder.dispensed"
    | "feeder.skipped"
    | "feeder.failed"
    | "feeder.food_low"
    | "config.changed";
  data: Record<string, unknown>;
}

export interface EventAck {
  aipap_version: "0.2";
  device_id: string;
  seq: number;
}

export interface CommandReply {
  aipap_version: "0.2";
  device_id: string;
  command_id: string;
  at: string | null;
  status: ReplyStatus;
  reason?: Reason;
  dispensed_g?: number | null;
}

export interface CachedCommand {
  command_id: string;
  expires_at_ms: number;
  /** Expiry as an age on the device clock; moves with clock jumps (§8.2). */
  held_until_ms?: number;
  /** `held_until_ms` minus the time of storing. */
  hold_ms?: number;
  reply: CommandReply;
}

export interface DispenseRecord {
  at_ms: number;
  amount_g: number;
  source: "schedule" | "command" | "button";
  entry_id?: string;
}

export interface InFlightDispense {
  source: "schedule" | "command" | "button";
  amount_g: number;
  command_id?: string;
  actor_type?: ActorType;
  entry_id?: string;
  local_date?: string;
  started_at_ms: number;
}

export interface FeederPersistentData {
  next_seq: number;
  events_dropped: number;
  event_queue: DeviceEvent[];
  limits: Limits | null;
  schedule: Schedule | null;
  schedule_set_at_ms: number | null;
  food: FoodLevel;
  fault: Fault | null;
  command_cache: CachedCommand[];
  dispense_records: DispenseRecord[];
  /** Maps `${entry_id}` -> scheduled time of its last run or skip; moves with clock jumps (§8.2). */
  entry_last_run_ms: Record<string, number>;
  in_flight: InFlightDispense | null;
  food_low_reported: boolean;
}
