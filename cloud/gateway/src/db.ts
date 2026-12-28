import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { constantTimeHexEqual } from "./crypto.js";

export interface DeviceRow {
  device_id: string;
  name: string;
  availability: string;
  description_json: string | null;
  state_json: string | null;
  pet_ids_json: string;
  bridge_source: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  unpaired_at: string | null;
}

export interface EventRow {
  device_id: string;
  seq: number;
  occurred_at: string | null;
  type: string;
  payload_json: string;
  received_at: string;
}

export interface CommandRow {
  command_id: string;
  device_id: string;
  type: string;
  actor_type: string;
  actor_id: string;
  grant_id: string | null;
  payload_json: string;
  issued_at: string;
  expires_at: string;
  reply_json: string | null;
  replied_at: string | null;
}

export interface GrantRow {
  grant_id: string;
  helper_id: string;
  principal_type: string;
  token_hash: string;
  device_ids_json: string;
  actions_json: string;
  not_before: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
}

export interface FeedRequestRow {
  request_id: string;
  device_id: string;
  amount_g: number;
  reason: string | null;
  assistant_id: string;
  grant_id: string | null;
  status: "pending" | "confirmed" | "denied" | "expired";
  confirm_code_hash: string | null;
  created_at: string;
  expires_at: string;
  confirmed_at: string | null;
  denied_at: string | null;
  confirmed_by_json: string | null;
  command_id: string | null;
}

export type ConfirmFeedRequestResult =
  | { outcome: "confirmed"; request: FeedRequestRow }
  | { outcome: "not_found" }
  | { outcome: "already_handled"; status: string }
  | { outcome: "expired" }
  | { outcome: "invalid_code" }
  | { outcome: "grant_inactive" }
  | { outcome: "read_only" };

export type DenyFeedRequestResult =
  | { outcome: "denied"; request: FeedRequestRow }
  | { outcome: "not_found" }
  | { outcome: "already_handled"; status: string }
  | { outcome: "expired" }
  | { outcome: "invalid_code" };

export interface ConfirmSessionRow {
  session_id: string;
  token_hash: string;
  role: "owner" | "helper";
  principal_id: string;
  grant_id: string | null;
  owner_token_hash: string | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface ConfirmTicketRow {
  ticket_hash: string;
  role: "owner" | "helper";
  principal_id: string;
  grant_id: string | null;
  owner_token_hash: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

export interface CareEventRow {
  event_id: string;
  device_id: string;
  pet_id: string;
  occurred_at: string;
  payload_json: string;
  created_at: string;
}

export class GatewayDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        availability TEXT NOT NULL DEFAULT 'offline',
        description_json TEXT,
        state_json TEXT,
        pet_ids_json TEXT NOT NULL DEFAULT '[]',
        bridge_source TEXT,
        last_seen_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        unpaired_at TEXT
      );

      CREATE TABLE IF NOT EXISTS bridge_event_dedup (
        device_id TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (device_id, dedup_key),
        FOREIGN KEY (device_id) REFERENCES devices(device_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        device_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        occurred_at TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL,
        PRIMARY KEY (device_id, seq),
        FOREIGN KEY (device_id) REFERENCES devices(device_id)
      );

      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        grant_id TEXT,
        payload_json TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        reply_json TEXT,
        replied_at TEXT,
        FOREIGN KEY (device_id) REFERENCES devices(device_id)
      );

      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY,
        helper_id TEXT NOT NULL,
        principal_type TEXT NOT NULL DEFAULT 'helper',
        token_hash TEXT NOT NULL UNIQUE,
        device_ids_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        not_before TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feed_requests (
        request_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        amount_g INTEGER NOT NULL,
        reason TEXT,
        assistant_id TEXT NOT NULL,
        grant_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        confirm_code_hash TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        confirmed_at TEXT,
        denied_at TEXT,
        confirmed_by_json TEXT,
        command_id TEXT,
        FOREIGN KEY (device_id) REFERENCES devices(device_id)
      );

      CREATE TABLE IF NOT EXISTS care_events (
        event_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        pet_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (device_id) REFERENCES devices(device_id)
      );

      CREATE TABLE IF NOT EXISTS confirm_sessions (
        session_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_id TEXT,
        owner_token_hash TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS confirm_tickets (
        ticket_hash TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_id TEXT,
        owner_token_hash TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
    `);

    // Upgrade existing grants tables created before principal_type was added.
    const grantCols = this.db.prepare("PRAGMA table_info(grants)").all() as Array<{ name: string }>;
    if (!grantCols.some((c) => c.name === "principal_type")) {
      this.db.exec("ALTER TABLE grants ADD COLUMN principal_type TEXT NOT NULL DEFAULT 'helper';");
    }

    // Upgrade existing devices tables created before bridge_source / last_seen_at were added.
    const deviceCols = this.db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>;
    if (!deviceCols.some((c) => c.name === "bridge_source")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN bridge_source TEXT;");
    }
    if (!deviceCols.some((c) => c.name === "last_seen_at")) {
      this.db.exec("ALTER TABLE devices ADD COLUMN last_seen_at TEXT;");
    }
  }

  /**
   * Ensures a bridged read-only device row exists. Returns false if the device was
   * explicitly unpaired (so the bridge does not silently re-add it).
   */
  upsertBridgedDevice(deviceId: string, name: string, bridgeSource: string, nowIso: string): boolean {
    const existing = this.db
      .prepare(`SELECT unpaired_at FROM devices WHERE device_id = ?`)
      .get(deviceId) as { unpaired_at: string | null } | undefined;
    if (existing) {
      return existing.unpaired_at === null;
    }
    this.db
      .prepare(
        `INSERT INTO devices (device_id, name, availability, pet_ids_json, bridge_source, created_at, updated_at)
         VALUES (?, ?, 'offline', '[]', ?, ?, ?)`,
      )
      .run(deviceId, name, bridgeSource, nowIso, nowIso);
    return true;
  }

  createDevice(deviceId: string, name: string, nowIso: string): void {
    this.db
      .prepare(
        `INSERT INTO devices (device_id, name, availability, pet_ids_json, created_at, updated_at)
         VALUES (?, ?, 'offline', '[]', ?, ?)`,
      )
      .run(deviceId, name, nowIso, nowIso);
  }

  getDevice(deviceId: string): DeviceRow | undefined {
    return this.db
      .prepare(`SELECT * FROM devices WHERE device_id = ? AND unpaired_at IS NULL`)
      .get(deviceId) as DeviceRow | undefined;
  }

  listDevices(allowedIds?: string[]): DeviceRow[] {
    if (allowedIds !== undefined) {
      if (allowedIds.length === 0) return [];
      const placeholders = allowedIds.map(() => "?").join(",");
      return this.db
        .prepare(
          `SELECT * FROM devices WHERE unpaired_at IS NULL AND device_id IN (${placeholders}) ORDER BY created_at ASC`,
        )
        .all(...allowedIds) as unknown as DeviceRow[];
    }
    return this.db
      .prepare(`SELECT * FROM devices WHERE unpaired_at IS NULL ORDER BY created_at ASC`)
      .all() as unknown as DeviceRow[];
  }

  unpairDevice(deviceId: string, nowIso: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE devices SET unpaired_at = ?, availability = 'offline', updated_at = ?
         WHERE device_id = ? AND unpaired_at IS NULL`,
      )
      .run(nowIso, nowIso, deviceId);
    return Number(res.changes) > 0;
  }

  setDevicePets(deviceId: string, petIds: string[], nowIso: string): boolean {
    const res = this.db
      .prepare(`UPDATE devices SET pet_ids_json = ?, updated_at = ? WHERE device_id = ? AND unpaired_at IS NULL`)
      .run(JSON.stringify(petIds), nowIso, deviceId);
    return Number(res.changes) > 0;
  }

  updateAvailability(deviceId: string, status: "online" | "offline", nowIso: string): void {
    this.db
      .prepare(`UPDATE devices SET availability = ?, updated_at = ? WHERE device_id = ? AND unpaired_at IS NULL`)
      .run(status, nowIso, deviceId);
  }

  /**
   * Records a bridged device as online and refreshes its message watchdog timestamp.
   */
  markBridgedDeviceSeen(deviceId: string, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE devices
         SET availability = 'online', last_seen_at = ?, updated_at = ?
         WHERE device_id = ? AND bridge_source IS NOT NULL AND unpaired_at IS NULL`,
      )
      .run(nowIso, nowIso, deviceId);
  }

  /**
   * Marks silent bridged devices offline once their last observed message is at or
   * before cutoffIso. Only affects devices matching bridgeSource.
   */
  markStaleBridgedDevicesOffline(bridgeSource: string, cutoffIso: string, nowIso: string): number {
    const res = this.db
      .prepare(
        `UPDATE devices
         SET availability = 'offline', updated_at = ?
         WHERE bridge_source = ?
           AND unpaired_at IS NULL
           AND availability = 'online'
           AND COALESCE(last_seen_at, updated_at) <= ?`,
      )
      .run(nowIso, bridgeSource, cutoffIso);
    return Number(res.changes);
  }

  updateDescription(deviceId: string, descriptionJson: string, nowIso: string): void {
    this.db
      .prepare(`UPDATE devices SET description_json = ?, updated_at = ? WHERE device_id = ? AND unpaired_at IS NULL`)
      .run(descriptionJson, nowIso, deviceId);
  }

  updateState(deviceId: string, stateJson: string, nowIso: string): void {
    this.db
      .prepare(`UPDATE devices SET state_json = ?, updated_at = ? WHERE device_id = ? AND unpaired_at IS NULL`)
      .run(stateJson, nowIso, deviceId);
  }

  /**
   * Durably stores a device event once by (device_id, seq) (§4.3) and, when provided,
   * the derived care event (§10) inside a single SQLite transaction.
   * Returns true if the event was newly inserted, false if duplicate.
   */
  insertEventWithCareEvent(
    event: {
      deviceId: string;
      seq: number;
      occurredAt: string | null;
      type: string;
      payloadJson: string;
      receivedAt: string;
    },
    careEvent: {
      eventId: string;
      deviceId: string;
      petId: string;
      occurredAt: string;
      payloadJson: string;
      createdAt: string;
    } | null,
  ): boolean {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO events (device_id, seq, occurred_at, type, payload_json, received_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          event.deviceId,
          event.seq,
          event.occurredAt,
          event.type,
          event.payloadJson,
          event.receivedAt,
        );
      const inserted = Number(res.changes) > 0;
      if (inserted && careEvent) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO care_events (event_id, device_id, pet_id, occurred_at, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            careEvent.eventId,
            careEvent.deviceId,
            careEvent.petId,
            careEvent.occurredAt,
            careEvent.payloadJson,
            careEvent.createdAt,
          );
      }
      this.db.exec("COMMIT;");
      return inserted;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Atomically stores a bridged event once per (device_id, dedup_key) with a strictly
   * monotonic seq that survives restarts. Never creates gateway-signed care events.
   */
  insertBridgedEventOnce(params: {
    deviceId: string;
    dedupKey: string;
    occurredAt: string | null;
    type: string;
    buildPayload: (seq: number) => Record<string, unknown>;
    receivedAt: string;
  }): { inserted: boolean; seq: number } {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare(`SELECT seq FROM bridge_event_dedup WHERE device_id = ? AND dedup_key = ?`)
        .get(params.deviceId, params.dedupKey) as { seq: number } | undefined;
      if (existing) {
        this.db.exec("ROLLBACK;");
        return { inserted: false, seq: existing.seq };
      }

      const maxRow = this.db
        .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE device_id = ?`)
        .get(params.deviceId) as { max_seq: number };
      const nextSeq = maxRow.max_seq + 1;
      const payload = params.buildPayload(nextSeq);

      this.db
        .prepare(
          `INSERT INTO events (device_id, seq, occurred_at, type, payload_json, received_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.deviceId,
          nextSeq,
          params.occurredAt,
          params.type,
          JSON.stringify(payload),
          params.receivedAt,
        );
      this.db
        .prepare(`INSERT INTO bridge_event_dedup (device_id, dedup_key, seq) VALUES (?, ?, ?)`)
        .run(params.deviceId, params.dedupKey, nextSeq);
      this.db.exec("COMMIT;");
      return { inserted: true, seq: nextSeq };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  insertEvent(
    deviceId: string,
    seq: number,
    occurredAt: string | null,
    type: string,
    payloadJson: string,
    receivedAt: string,
  ): boolean {
    return this.insertEventWithCareEvent(
      { deviceId, seq, occurredAt, type, payloadJson, receivedAt },
      null,
    );
  }

  listEvents(
    deviceId: string,
    sinceSeq = 0,
    limit = 100,
    excludeLocation = false,
    sinceIso?: string,
    eventType?: string,
  ): EventRow[] {
    // Allow up to 501 so callers requesting max limit (500) can detect has_more with limit + 1.
    const clamped = Math.max(1, Math.min(limit, 501));
    const clauses = ["device_id = ?", "seq > ?"];
    const params: Array<string | number> = [deviceId, sinceSeq];
    if (excludeLocation) {
      clauses.push("type != 'tracker.zone'");
    }
    if (sinceIso) {
      // §4.3: Devices with an unset clock emit occurred_at: null; fall back to received_at so meals are not dropped.
      clauses.push("COALESCE(occurred_at, received_at) >= ?");
      params.push(sinceIso);
    }
    if (eventType) {
      clauses.push("type = ?");
      params.push(eventType);
    }
    params.push(clamped);
    return this.db
      .prepare(
        `SELECT * FROM events WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
      )
      .all(...params) as unknown as EventRow[];
  }

  insertCareEvent(
    eventId: string,
    deviceId: string,
    petId: string,
    occurredAt: string,
    payloadJson: string,
    createdAt: string,
  ): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO care_events (event_id, device_id, pet_id, occurred_at, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(eventId, deviceId, petId, occurredAt, payloadJson, createdAt);
    return Number(res.changes) > 0;
  }

  listCareEvents(deviceId: string): CareEventRow[] {
    return this.db
      .prepare(`SELECT * FROM care_events WHERE device_id = ? ORDER BY occurred_at ASC, event_id ASC`)
      .all(deviceId) as unknown as CareEventRow[];
  }

  upsertCommand(row: {
    command_id: string;
    device_id: string;
    type: string;
    actor_type: string;
    actor_id: string;
    grant_id: string | null;
    payload_json: string;
    issued_at: string;
    expires_at: string;
  }): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO commands
         (command_id, device_id, type, actor_type, actor_id, grant_id, payload_json, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.command_id,
        row.device_id,
        row.type,
        row.actor_type,
        row.actor_id,
        row.grant_id,
        row.payload_json,
        row.issued_at,
        row.expires_at,
      );
    return Number(res.changes) > 0;
  }

  getCommand(commandId: string): CommandRow | undefined {
    return this.db
      .prepare(`SELECT * FROM commands WHERE command_id = ?`)
      .get(commandId) as CommandRow | undefined;
  }

  saveCommandReply(deviceId: string, commandId: string, replyJson: string, repliedAt: string): void {
    this.db
      .prepare(`UPDATE commands SET reply_json = ?, replied_at = ? WHERE command_id = ? AND device_id = ?`)
      .run(replyJson, repliedAt, commandId, deviceId);
  }

  createGrant(grant: {
    grant_id: string;
    helper_id: string;
    principal_type?: "helper" | "assistant";
    token_hash: string;
    device_ids: string[];
    actions: string[];
    not_before: string;
    expires_at: string;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO grants
         (grant_id, helper_id, principal_type, token_hash, device_ids_json, actions_json, not_before, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.grant_id,
        grant.helper_id,
        grant.principal_type ?? "helper",
        grant.token_hash,
        JSON.stringify(grant.device_ids),
        JSON.stringify(grant.actions),
        grant.not_before,
        grant.expires_at,
        grant.created_at,
      );
  }

  getGrantByTokenHash(tokenHash: string): GrantRow | undefined {
    return this.db
      .prepare(`SELECT * FROM grants WHERE token_hash = ?`)
      .get(tokenHash) as GrantRow | undefined;
  }

  getGrantById(grantId: string): GrantRow | undefined {
    return this.db
      .prepare(`SELECT * FROM grants WHERE grant_id = ?`)
      .get(grantId) as GrantRow | undefined;
  }

  listGrants(): GrantRow[] {
    return this.db
      .prepare(`SELECT * FROM grants ORDER BY created_at DESC`)
      .all() as unknown as GrantRow[];
  }

  revokeGrant(grantId: string, nowIso: string): boolean {
    const res = this.db
      .prepare(`UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`)
      .run(nowIso, grantId);
    return Number(res.changes) > 0;
  }

  createFeedRequest(req: {
    request_id: string;
    device_id: string;
    amount_g: number;
    reason: string | null;
    assistant_id: string;
    grant_id: string | null;
    confirm_code_hash: string;
    created_at: string;
    expires_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO feed_requests
         (request_id, device_id, amount_g, reason, assistant_id, grant_id, status, confirm_code_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        req.request_id,
        req.device_id,
        req.amount_g,
        req.reason,
        req.assistant_id,
        req.grant_id,
        req.confirm_code_hash,
        req.created_at,
        req.expires_at,
      );
  }

  getFeedRequest(requestId: string): FeedRequestRow | undefined {
    return this.db
      .prepare(`SELECT * FROM feed_requests WHERE request_id = ?`)
      .get(requestId) as FeedRequestRow | undefined;
  }

  listFeedRequests(allowedDeviceIds?: string[], statusFilter?: string, nowIso?: string): FeedRequestRow[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (allowedDeviceIds !== undefined) {
      if (allowedDeviceIds.length === 0) return [];
      clauses.push(`device_id IN (${allowedDeviceIds.map(() => "?").join(",")})`);
      params.push(...allowedDeviceIds);
    }
    if (statusFilter) {
      if (statusFilter === "pending" && nowIso) {
        clauses.push("status = 'pending' AND expires_at > ?");
        params.push(nowIso);
      } else if (statusFilter === "expired" && nowIso) {
        clauses.push("(status = 'expired' OR (status = 'pending' AND expires_at <= ?))");
        params.push(nowIso);
      } else {
        clauses.push("status = ?");
        params.push(statusFilter);
      }
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM feed_requests ${where} ORDER BY created_at DESC LIMIT 100`)
      .all(...params) as unknown as FeedRequestRow[];
  }

  /**
   * Atomically transitions a pending feed request to confirmed, clears its one-time code hash,
   * and records the resulting command row so one confirmation produces at most one command_id.
   */
  confirmFeedRequest(params: {
    requestId: string;
    nowMs: number;
    nowIso: string;
    expectedCodeHash?: string;
    buildCommand: (row: FeedRequestRow) => {
      command_id: string;
      type: string;
      actor_type: string;
      actor_id: string;
      grant_id: string | null;
      confirmed_by_json: string;
      payload_json: string;
      issued_at: string;
      expires_at: string;
    } | null;
  }): ConfirmFeedRequestResult {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare(`SELECT * FROM feed_requests WHERE request_id = ?`)
        .get(params.requestId) as FeedRequestRow | undefined;
      if (!row) {
        this.db.exec("ROLLBACK;");
        return { outcome: "not_found" };
      }
      if (row.status !== "pending") {
        this.db.exec("ROLLBACK;");
        return { outcome: "already_handled", status: row.status };
      }
      const expiresMs = Date.parse(row.expires_at);
      if (Number.isNaN(expiresMs) || params.nowMs >= expiresMs) {
        this.db
          .prepare(`UPDATE feed_requests SET status = 'expired', confirm_code_hash = NULL WHERE request_id = ?`)
          .run(row.request_id);
        this.db.exec("COMMIT;");
        return { outcome: "expired" };
      }
      if (params.expectedCodeHash !== undefined) {
        if (
          !row.confirm_code_hash ||
          !constantTimeHexEqual(params.expectedCodeHash, row.confirm_code_hash)
        ) {
          this.db.exec("ROLLBACK;");
          return { outcome: "invalid_code" };
        }
      }
      if (row.grant_id !== null) {
        const grant = this.db
          .prepare(`SELECT * FROM grants WHERE grant_id = ?`)
          .get(row.grant_id) as GrantRow | undefined;
        if (
          !grant ||
          grant.revoked_at !== null ||
          params.nowMs < Date.parse(grant.not_before) ||
          params.nowMs >= Date.parse(grant.expires_at)
        ) {
          this.db.exec("ROLLBACK;");
          return { outcome: "grant_inactive" };
        }
      }
      const device = this.db
        .prepare(`SELECT device_id, bridge_source FROM devices WHERE device_id = ? AND unpaired_at IS NULL`)
        .get(row.device_id) as { device_id: string; bridge_source: string | null } | undefined;
      if (!device) {
        this.db.exec("ROLLBACK;");
        return { outcome: "not_found" };
      }
      if (device.bridge_source !== null) {
        this.db.exec("ROLLBACK;");
        return { outcome: "read_only" };
      }

      const cmd = params.buildCommand(row);
      if (!cmd) {
        this.db.exec("ROLLBACK;");
        return { outcome: "grant_inactive" };
      }

      this.db
        .prepare(
          `INSERT INTO commands
           (command_id, device_id, type, actor_type, actor_id, grant_id, payload_json, issued_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          cmd.command_id,
          row.device_id,
          cmd.type,
          cmd.actor_type,
          cmd.actor_id,
          cmd.grant_id,
          cmd.payload_json,
          cmd.issued_at,
          cmd.expires_at,
        );

      this.db
        .prepare(
          `UPDATE feed_requests
           SET status = 'confirmed', confirm_code_hash = NULL, confirmed_at = ?, confirmed_by_json = ?, command_id = ?
           WHERE request_id = ? AND status = 'pending'`,
        )
        .run(params.nowIso, cmd.confirmed_by_json, cmd.command_id, row.request_id);

      const updated = this.db
        .prepare(`SELECT * FROM feed_requests WHERE request_id = ?`)
        .get(row.request_id) as unknown as FeedRequestRow;
      this.db.exec("COMMIT;");
      return { outcome: "confirmed", request: updated };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  denyFeedRequest(params: {
    requestId: string;
    nowMs: number;
    nowIso: string;
    expectedCodeHash?: string;
  }): DenyFeedRequestResult {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare(`SELECT * FROM feed_requests WHERE request_id = ?`)
        .get(params.requestId) as FeedRequestRow | undefined;
      if (!row) {
        this.db.exec("ROLLBACK;");
        return { outcome: "not_found" };
      }
      if (row.status !== "pending") {
        this.db.exec("ROLLBACK;");
        return { outcome: "already_handled", status: row.status };
      }
      const expiresMs = Date.parse(row.expires_at);
      if (Number.isNaN(expiresMs) || params.nowMs >= expiresMs) {
        this.db
          .prepare(`UPDATE feed_requests SET status = 'expired', confirm_code_hash = NULL WHERE request_id = ?`)
          .run(row.request_id);
        this.db.exec("COMMIT;");
        return { outcome: "expired" };
      }
      if (params.expectedCodeHash !== undefined) {
        if (
          !row.confirm_code_hash ||
          !constantTimeHexEqual(params.expectedCodeHash, row.confirm_code_hash)
        ) {
          this.db.exec("ROLLBACK;");
          return { outcome: "invalid_code" };
        }
      }
      this.db
        .prepare(
          `UPDATE feed_requests
           SET status = 'denied', confirm_code_hash = NULL, denied_at = ?
           WHERE request_id = ? AND status = 'pending'`,
        )
        .run(params.nowIso, row.request_id);
      const updated = this.db
        .prepare(`SELECT * FROM feed_requests WHERE request_id = ?`)
        .get(row.request_id) as unknown as FeedRequestRow;
      this.db.exec("COMMIT;");
      return { outcome: "denied", request: updated };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  createConfirmSession(session: {
    session_id: string;
    token_hash: string;
    role: "owner" | "helper";
    principal_id: string;
    grant_id: string | null;
    owner_token_hash: string | null;
    created_at: string;
    expires_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO confirm_sessions
         (session_id, token_hash, role, principal_id, grant_id, owner_token_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.session_id,
        session.token_hash,
        session.role,
        session.principal_id,
        session.grant_id,
        session.owner_token_hash,
        session.created_at,
        session.expires_at,
      );
  }

  getConfirmSessionByTokenHash(tokenHash: string): ConfirmSessionRow | undefined {
    return this.db
      .prepare(`SELECT * FROM confirm_sessions WHERE token_hash = ?`)
      .get(tokenHash) as ConfirmSessionRow | undefined;
  }

  revokeConfirmSession(sessionId: string, nowIso: string): boolean {
    const res = this.db
      .prepare(`UPDATE confirm_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL`)
      .run(nowIso, sessionId);
    return Number(res.changes) > 0;
  }

  createConfirmTicket(ticket: {
    ticket_hash: string;
    role: "owner" | "helper";
    principal_id: string;
    grant_id: string | null;
    owner_token_hash: string | null;
    created_at: string;
    expires_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO confirm_tickets
         (ticket_hash, role, principal_id, grant_id, owner_token_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ticket.ticket_hash,
        ticket.role,
        ticket.principal_id,
        ticket.grant_id,
        ticket.owner_token_hash,
        ticket.created_at,
        ticket.expires_at,
      );
  }

  consumeConfirmTicket(ticketHash: string, nowMs: number, nowIso: string): ConfirmTicketRow | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare(`SELECT * FROM confirm_tickets WHERE ticket_hash = ?`)
        .get(ticketHash) as ConfirmTicketRow | undefined;
      if (!row || row.used_at !== null || nowMs >= Date.parse(row.expires_at)) {
        this.db.exec("ROLLBACK;");
        return null;
      }
      this.db
        .prepare(`UPDATE confirm_tickets SET used_at = ? WHERE ticket_hash = ? AND used_at IS NULL`)
        .run(nowIso, ticketHash);
      this.db.exec("COMMIT;");
      return { ...row, used_at: nowIso };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
