import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DeviceRow {
  device_id: string;
  name: string;
  availability: string;
  description_json: string | null;
  state_json: string | null;
  pet_ids_json: string;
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
  token_hash: string;
  device_ids_json: string;
  actions_json: string;
  not_before: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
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
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        unpaired_at TEXT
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
        token_hash TEXT NOT NULL UNIQUE,
        device_ids_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        not_before TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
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
    `);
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

  listEvents(deviceId: string, sinceSeq = 0, limit = 100, excludeLocation = false): EventRow[] {
    const clamped = Math.max(1, Math.min(limit, 500));
    if (excludeLocation) {
      return this.db
        .prepare(
          `SELECT * FROM events WHERE device_id = ? AND seq > ? AND type != 'tracker.zone' ORDER BY seq ASC LIMIT ?`,
        )
        .all(deviceId, sinceSeq, clamped) as unknown as EventRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM events WHERE device_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(deviceId, sinceSeq, clamped) as unknown as EventRow[];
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
         (grant_id, helper_id, token_hash, device_ids_json, actions_json, not_before, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.grant_id,
        grant.helper_id,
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

  close(): void {
    this.db.close();
  }
}
