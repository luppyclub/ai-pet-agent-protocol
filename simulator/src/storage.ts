import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FeederPersistentData } from "./types.js";

export interface FeederStore {
  load(): FeederPersistentData;
  save(data: FeederPersistentData): void;
}

export function createInitialPersistentData(): FeederPersistentData {
  return {
    next_seq: 1,
    events_dropped: 0,
    event_queue: [],
    limits: null,
    schedule: null,
    schedule_set_at_ms: null,
    food: "ok",
    fault: null,
    command_cache: [],
    dispense_records: [],
    entry_last_date: {},
    entry_skipped_date: {},
    in_flight: null,
    food_low_reported: false,
  };
}

export class MemoryFeederStore implements FeederStore {
  private data: FeederPersistentData;

  constructor(initial?: FeederPersistentData) {
    this.data = initial ? structuredClone(initial) : createInitialPersistentData();
  }

  load(): FeederPersistentData {
    return structuredClone(this.data);
  }

  save(data: FeederPersistentData): void {
    this.data = structuredClone(data);
  }
}

export class FileFeederStore implements FeederStore {
  constructor(private readonly filePath: string) {}

  load(): FeederPersistentData {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<FeederPersistentData>;
      return {
        ...createInitialPersistentData(),
        ...parsed,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return createInitialPersistentData();
      }
      throw error;
    }
  }

  save(data: FeederPersistentData): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}
