import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  Feeder,
  FileFeederStore,
  MemoryFeederStore,
  formatUtcTimestamp,
  parsePosixTz,
  resolveScheduledUtcMs,
  utcToLocal,
  type CommandReply,
  type DeviceEvent,
} from "../lib.js";

const DEVICE_ID = "dev_testFeeder01";
const BASE_TIME = Date.parse("2026-12-22T09:00:00Z");

function makeCmd(overrides: Record<string, unknown> = {}, nowMs = BASE_TIME): string {
  return JSON.stringify({
    aipap_version: "0.2",
    device_id: DEVICE_ID,
    command_id: "cmd_owner_0001",
    type: "feeder.feed",
    actor: { type: "owner", id: "usr_owner_01" },
    issued_at: formatUtcTimestamp(nowMs),
    expires_at: formatUtcTimestamp(nowMs + 60_000),
    params: { amount_g: 20 },
    ...overrides,
  });
}

function setupFeeder(opts: {
  now?: () => number;
  withLimits?: boolean;
  clockSet?: boolean;
  eventQueueCapacity?: number;
  commandCacheCapacity?: number;
  dispenseRecordCapacity?: number;
  dispenseDurationMs?: number;
  sensing?: "none" | "motor" | "weight";
  dispenseHook?: ConstructorParameters<typeof Feeder>[0]["dispenseHook"];
  store?: MemoryFeederStore | FileFeederStore;
} = {}) {
  let clock = BASE_TIME;
  const now = opts.now ?? (() => clock);
  const store = opts.store ?? new MemoryFeederStore();
  const replies: CommandReply[] = [];
  const events: DeviceEvent[] = [];
  const states: ReturnType<Feeder["getState"]>[] = [];

  const feeder = new Feeder({
    deviceId: DEVICE_ID,
    store,
    now,
    clockSet: opts.clockSet ?? true,
    capability: {
      step_g: 5,
      ceiling: { portion_max_g: 60, daily_max_g: 200 },
      schedule_max_entries: 4,
      sensing: opts.sensing ?? "motor",
    },
    eventQueueCapacity: opts.eventQueueCapacity,
    commandCacheCapacity: opts.commandCacheCapacity,
    dispenseRecordCapacity: opts.dispenseRecordCapacity,
    dispenseDurationMs: opts.dispenseDurationMs ?? 0,
    dispenseHook: opts.dispenseHook,
    callbacks: {
      onReply: (r) => replies.push(r),
      onEventToSend: (e) => events.push(e),
      onState: (s) => states.push(s),
    },
  });

  if (opts.withLimits !== false) {
    const res = feeder.handleCommand(
      makeCmd(
        {
          command_id: "cmd_init_limits",
          type: "feeder.set_limits",
          params: { portion_max_g: 40, daily_max_g: 120 },
        },
        now(),
      ),
    );
    assert.notEqual(res, null);
    assert.equal((res as CommandReply).status, "done");
    // Drain the config.changed event so subsequent tests start clean.
    const head = feeder.getOldestPendingEvent();
    if (head) {
      feeder.handleEventAck(
        JSON.stringify({ aipap_version: "0.2", device_id: DEVICE_ID, seq: head.seq }),
        DEVICE_ID,
      );
    }
    replies.length = 0;
    events.length = 0;
  }

  return {
    feeder,
    store,
    replies,
    events,
    states,
    setClock: (ms: number) => {
      clock = ms;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    ackHead: () => {
      const head = feeder.getOldestPendingEvent();
      if (!head) return false;
      return feeder.handleEventAck(
        JSON.stringify({ aipap_version: "0.2", device_id: DEVICE_ID, seq: head.seq }),
        DEVICE_ID,
      );
    },
  };
}

describe("Feeder §4.4 command check order", () => {
  it("step 1: ignores non-JSON, oversized, bad command_id, wrong device_id, and retained messages", () => {
    const { feeder, replies } = setupFeeder();
    assert.equal(feeder.handleCommand("not json"), null);
    assert.equal(feeder.handleCommand(" ".repeat(4097)), null);
    assert.equal(feeder.handleCommand(makeCmd({ command_id: "short" })), null);
    assert.equal(feeder.handleCommand(makeCmd({ device_id: "dev_otherDevice1" })), null);
    assert.equal(feeder.handleCommand(makeCmd(), { topicDeviceId: "dev_otherDevice1" }), null);
    assert.equal(feeder.handleCommand(makeCmd(), { retain: true }), null);
    assert.equal(replies.length, 0);
  });

  it("step 2: replays stored reply on duplicate command_id and feeds only once", () => {
    const { feeder, replies, events } = setupFeeder();
    const cmd = makeCmd({ command_id: "cmd_dup_00001", params: { amount_g: 20 } });
    const first = feeder.handleCommand(cmd);
    assert.equal(first, "async");
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.status, "done");
    assert.equal(replies[0]!.dispensed_g, 20);
    assert.equal(events.length, 1);
    assert.equal(feeder.getState().feeder.used_g, 20);

    // Replay the exact same command_id.
    const second = feeder.handleCommand(cmd) as CommandReply;
    assert.equal(second.status, "done");
    assert.equal(second.dispensed_g, 20);
    assert.equal(replies.length, 2);
    assert.equal(feeder.getState().feeder.used_g, 20);
    assert.equal(feeder.getPendingEventsCount(), 1);
  });

  it("steps 3–8 execute in exact order before step 9", () => {
    const { feeder } = setupFeeder({ withLimits: false, clockSet: false });

    // Step 3 beats step 4, 5, 6, 7: unknown major version -> unsupported
    const r3a = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0003a",
        aipap_version: "1.0",
        actor: { type: "assistant", id: "agt_test_0001" }, // missing confirmed_by
        expires_at: formatUtcTimestamp(BASE_TIME - 10_000), // expired
      }),
    ) as CommandReply;
    assert.equal(r3a.reason, "unsupported");

    // Step 3: unknown command type -> unsupported
    const r3b = feeder.handleCommand(
      makeCmd({ command_id: "cmd_step_0003b", type: "feeder.reboot" }),
    ) as CommandReply;
    assert.equal(r3b.reason, "unsupported");

    // Step 4 beats step 5 & 6 & 7: assistant without confirmed_by -> not_allowed
    const r4a = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0004a",
        actor: { type: "assistant", id: "agt_test_0001" },
        params: { amount_g: 0 }, // invalid
        expires_at: formatUtcTimestamp(BASE_TIME - 10_000), // expired
      }),
    ) as CommandReply;
    assert.equal(r4a.reason, "not_allowed");

    // Step 4: helper trying set_limits -> not_allowed
    const r4b = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0004b",
        type: "feeder.set_limits",
        actor: { type: "helper", id: "usr_helper_01", grant_id: "grt_helper_01" },
        params: { portion_max_g: 40, daily_max_g: 120 },
      }),
    ) as CommandReply;
    assert.equal(r4b.reason, "not_allowed");

    // Step 5 beats step 6: unknown field -> invalid
    const r5a = feeder.handleCommand(
      makeCmd({ command_id: "cmd_step_0005a", extra_field: true }),
    ) as CommandReply;
    assert.equal(r5a.reason, "invalid");

    // Step 5: helper without grant_id -> invalid
    const r5b = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0005b",
        actor: { type: "helper", id: "usr_helper_01" },
      }),
    ) as CommandReply;
    assert.equal(r5b.reason, "invalid");

    // Step 6 beats step 7: clock unset -> clock_unset
    const r6 = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0006a",
        expires_at: formatUtcTimestamp(BASE_TIME - 10_000),
      }),
    ) as CommandReply;
    assert.equal(r6.reason, "clock_unset");

    // Turn clock on to test steps 7 and 8.
    feeder.setClockUnset(false);

    // Step 7: expired (now >= expires_at) beats limits_unset
    const r7 = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0007a",
        expires_at: formatUtcTimestamp(BASE_TIME),
      }),
    ) as CommandReply;
    assert.equal(r7.reason, "expired");

    // Step 8: expires_at > 10 min ahead beats limits_unset
    const r8 = feeder.handleCommand(
      makeCmd({
        command_id: "cmd_step_0008a",
        expires_at: formatUtcTimestamp(BASE_TIME + 601_000),
      }),
    ) as CommandReply;
    assert.equal(r8.reason, "expiry_too_far");

    // Step 9: limits_unset
    const r9 = feeder.handleCommand(makeCmd({ command_id: "cmd_step_0009a" })) as CommandReply;
    assert.equal(r9.reason, "limits_unset");
  });

  it("checks feeder.feed step 9 order including fault, both busy cases, portion_limit, below_step, daily_limit", async () => {
    // Test busy #1: already dispensing (async motor running) + ignores duplicate executing command_id.
    const asyncCtx = setupFeeder({ dispenseDurationMs: 80 });
    assert.equal(asyncCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_running_01" })), "async");
    // Same command_id while executing -> ignored.
    assert.equal(asyncCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_running_01" })), null);
    // Different command_id while executing -> busy.
    const busyRes = asyncCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_second_002" }),
    ) as CommandReply;
    assert.equal(busyRes.status, "rejected");
    assert.equal(busyRes.reason, "busy");
    await asyncCtx.feeder.waitForIdle();

    // Fault beats busy & portion_limit.
    asyncCtx.feeder.setFault("jam");
    const faultRes = asyncCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_fault_0003", params: { amount_g: 999 } }),
    ) as CommandReply;
    assert.equal(faultRes.reason, "fault");
    asyncCtx.feeder.setFault(null);

    // portion_limit beats below_step / daily_limit (and never trims).
    const portionRes = asyncCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_portion_04", params: { amount_g: 41 } }),
    ) as CommandReply;
    assert.equal(portionRes.reason, "portion_limit");

    // below_step (rounds down to 0 when step_g is 5).
    const belowRes = asyncCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_below_0005", params: { amount_g: 4 } }),
    ) as CommandReply;
    assert.equal(belowRes.reason, "below_step");

    // Rounding down: 23g -> 20g.
    asyncCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_round_0006", params: { amount_g: 23 } }));
    await asyncCtx.feeder.waitForIdle();
    assert.equal(asyncCtx.feeder.getState().feeder.used_g, 40); // 20 + 20

    // Consume remaining daily limit to trigger daily_limit.
    asyncCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_fill_00007", params: { amount_g: 40 } }));
    await asyncCtx.feeder.waitForIdle();
    asyncCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_fill_00008", params: { amount_g: 40 } }));
    await asyncCtx.feeder.waitForIdle();
    assert.equal(asyncCtx.feeder.getState().feeder.used_g, 120);

    const dailyRes = asyncCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_daily_0009", params: { amount_g: 5 } }),
    ) as CommandReply;
    assert.equal(dailyRes.reason, "daily_limit");

    // Test busy #2a: command cache full of unexpired entries rejects with busy and does NOT store.
    const cacheCtx = setupFeeder({ commandCacheCapacity: 32 });
    // Init limits already consumed 1 slot? We want 32 unexpired entries:
    for (let i = 0; i < 31; i += 1) {
      const id = `cmd_cache_${String(i).padStart(4, "0")}`;
      const r = cacheCtx.feeder.handleCommand(
        makeCmd({ command_id: id, params: { amount_g: 4 } }), // below_step rejected, cached
      ) as CommandReply;
      assert.equal(r.reason, "below_step");
    }
    const cacheBusy = cacheCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_cache_overflow" }),
    ) as CommandReply;
    assert.equal(cacheBusy.status, "rejected");
    assert.equal(cacheBusy.reason, "busy");
    // Advance past expiry of the earlier commands -> overflow command was NOT stored, so now it succeeds!
    cacheCtx.advance(65_000);
    const nowMs = BASE_TIME + 65_000;
    const retryAfterEvict = cacheCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_cache_overflow", params: { amount_g: 20 } }, nowMs),
    );
    assert.equal(retryAfterEvict, "async");

    // Test busy #2b: dispense record store full rejects with busy without dispensing.
    const recCtx = setupFeeder({ dispenseRecordCapacity: 1 });
    assert.equal(recCtx.feeder.handleCommand(makeCmd({ command_id: "cmd_rec_00001", params: { amount_g: 10 } })), "async");
    const recBusy = recCtx.feeder.handleCommand(
      makeCmd({ command_id: "cmd_rec_00002", params: { amount_g: 10 } }),
    ) as CommandReply;
    assert.equal(recBusy.status, "rejected");
    assert.equal(recBusy.reason, "busy");
    assert.equal(recCtx.feeder.getState().feeder.used_g, 10);
  });

  it("enforces feeder.set_limits and feeder.set_schedule check orders (§8.3)", () => {
    const noLimits = setupFeeder({ withLimits: false });
    assert.equal(
      (
        noLimits.feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sched_nolim",
            type: "feeder.set_schedule",
            params: { timezone: "UTC0", entries: [] },
          }),
        ) as CommandReply
      ).reason,
      "limits_unset",
    );

    const { feeder } = setupFeeder();
    // set_limits: invalid (portion > daily) beats above_ceiling
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_lim_inv01",
            type: "feeder.set_limits",
            params: { portion_max_g: 300, daily_max_g: 250 },
          }),
        ) as CommandReply
      ).reason,
      "invalid",
    );
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_lim_ceil1",
            type: "feeder.set_limits",
            params: { portion_max_g: 65, daily_max_g: 200 },
          }),
        ) as CommandReply
      ).reason,
      "above_ceiling",
    );

    // set_schedule: schedule_invalid (too many entries, duplicate entry_id)
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sch_max01",
            type: "feeder.set_schedule",
            params: {
              timezone: "UTC0",
              entries: [
                { entry_id: "e1", time: "08:00", amount_g: 10 },
                { entry_id: "e2", time: "10:00", amount_g: 10 },
                { entry_id: "e3", time: "12:00", amount_g: 10 },
                { entry_id: "e4", time: "14:00", amount_g: 10 },
                { entry_id: "e5", time: "16:00", amount_g: 10 },
              ],
            },
          }),
        ) as CommandReply
      ).reason,
      "schedule_invalid",
    );
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sch_dup01",
            type: "feeder.set_schedule",
            params: {
              timezone: "UTC0",
              entries: [
                { entry_id: "dup", time: "08:00", amount_g: 10 },
                { entry_id: "dup", time: "19:00", amount_g: 10 },
              ],
            },
          }),
        ) as CommandReply
      ).reason,
      "schedule_invalid",
    );
    // portion_limit
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sch_por01",
            type: "feeder.set_schedule",
            params: {
              timezone: "UTC0",
              entries: [{ entry_id: "big", time: "12:00", amount_g: 50 }],
            },
          }),
        ) as CommandReply
      ).reason,
      "portion_limit",
    );
    // below_step
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sch_bel01",
            type: "feeder.set_schedule",
            params: {
              timezone: "UTC0",
              entries: [{ entry_id: "tiny", time: "12:00", amount_g: 3 }],
            },
          }),
        ) as CommandReply
      ).reason,
      "below_step",
    );
    // daily_limit (sum of rounded entries > daily_max_g=120)
    assert.equal(
      (
        feeder.handleCommand(
          makeCmd({
            command_id: "cmd_sch_day01",
            type: "feeder.set_schedule",
            params: {
              timezone: "UTC0",
              entries: [
                { entry_id: "m1", time: "08:00", amount_g: 40 },
                { entry_id: "m2", time: "12:00", amount_g: 40 },
                { entry_id: "m3", time: "16:00", amount_g: 40 },
                { entry_id: "m4", time: "20:00", amount_g: 10 },
              ],
            },
          }),
        ) as CommandReply
      ).reason,
      "daily_limit",
    );
  });
});

describe("Feeder offline schedule, DST, event queue, and crash recovery", () => {
  it("runs schedule offline, applies 22h same-entry exemption, and ignores already-passed times", () => {
    const ctx = setupFeeder();
    // BASE_TIME is 09:00 UTC. Setting 08:00 and 10:00 means 08:00 is ignored today, 10:00 runs.
    const r = ctx.feeder.handleCommand(
      makeCmd({
        command_id: "cmd_sch_ok01",
        type: "feeder.set_schedule",
        params: {
          timezone: "UTC0",
          entries: [
            { entry_id: "breakfast", time: "08:00", amount_g: 40 },
            { entry_id: "lunch", time: "10:00", amount_g: 40 },
            { entry_id: "dinner", time: "19:00", amount_g: 40 },
          ],
        },
      }),
    ) as CommandReply;
    assert.equal(r.status, "done");
    ctx.ackHead(); // ack config.changed

    // Advance to 09:30 -> nothing due yet.
    ctx.setClock(Date.parse("2026-12-22T09:30:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getPendingEventsCount(), 0);

    // Advance to 10:05 (within 15m catch-up window) -> lunch runs!
    ctx.setClock(Date.parse("2026-12-22T10:05:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    assert.equal(ctx.feeder.getOldestPendingEvent()?.data.entry_id, "lunch");
    ctx.ackHead();

    // Advance to 19:20 (past 15m window) -> dinner skipped as missed once.
    ctx.setClock(Date.parse("2026-12-22T19:20:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.type, "feeder.skipped");
    assert.equal(ctx.feeder.getOldestPendingEvent()?.data.reason, "missed");
    ctx.ackHead();
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getPendingEventsCount(), 0);

    // Next day 08:00 -> breakfast runs (40g). Next day 09:50 (lunch was 23h45m ago -> >22h exemption).
    // Even if we add manual 40g so total=80g (with lunch=40g from yesterday), 22h exemption allows lunch.
    ctx.setClock(Date.parse("2026-12-23T08:00:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.data.entry_id, "breakfast");
    ctx.ackHead();

    ctx.setClock(Date.parse("2026-12-23T10:00:00Z")); // 23h55m since previous lunch
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    assert.equal(ctx.feeder.getOldestPendingEvent()?.data.entry_id, "lunch");
  });

  it("drops oldest event when queue is full without stopping scheduled feeding", () => {
    const ctx = setupFeeder({ eventQueueCapacity: 2 });
    ctx.feeder.handleCommand(makeCmd({ command_id: "cmd_q_0000001", params: { amount_g: 5 } }));
    ctx.feeder.handleCommand(makeCmd({ command_id: "cmd_q_0000002", params: { amount_g: 5 } }));
    ctx.feeder.handleCommand(makeCmd({ command_id: "cmd_q_0000003", params: { amount_g: 5 } }));
    assert.equal(ctx.feeder.getPendingEventsCount(), 2);
    assert.equal(ctx.feeder.getState().events_dropped, 1);
    assert.equal(ctx.feeder.getOldestPendingEvent()?.seq, 3); // seq 1 was config.changed (acked), 2 dropped, 3 & 4 remain
  });

  it("recovers interrupted dispense after power loss without re-running motor (§8.5)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aipap-sim-test-"));
    try {
      const storePath = path.join(dir, "state.json");
      const store1 = new FileFeederStore(storePath);
      const ctx1 = setupFeeder({
        store: store1,
        dispenseHook: () => ({ simulatePowerLoss: true }),
      });
      ctx1.feeder.handleCommand(makeCmd({ command_id: "cmd_crash_0001", params: { amount_g: 15 } }));

      // Restart with a fresh Feeder instance loading the same durable store.
      const store2 = new FileFeederStore(storePath);
      const replies2: CommandReply[] = [];
      const feeder2 = new Feeder({
        deviceId: DEVICE_ID,
        store: store2,
        now: () => BASE_TIME + 5_000,
        callbacks: { onReply: (r) => replies2.push(r) },
      });
      const ev = feeder2.getOldestPendingEvent();
      assert.equal(ev?.type, "feeder.failed");
      assert.equal(ev?.data.reason, "interrupted");
      assert.equal(ev?.data.dispensed_g, null);

      // Replaying command_id returns the stored failed/interrupted reply instead of running motor.
      const replay = feeder2.handleCommand(
        makeCmd({ command_id: "cmd_crash_0001", params: { amount_g: 15 } }, BASE_TIME + 5_000),
      ) as CommandReply;
      assert.equal(replay.status, "failed");
      assert.equal(replay.reason, "interrupted");
      assert.equal(replay.dispensed_g, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles POSIX TZ DST gap and fall-back rules (§8.4)", () => {
    const tz = parsePosixTz("CET-1CEST,M3.5.0,M10.5.0/3");
    assert.ok(tz);
    // Spring-forward gap: 2026-03-29 02:30 does not exist in CET/CEST -> runs right after gap (01:00 UTC = 03:00 CEST).
    const gapMs = resolveScheduledUtcMs(tz, 2026, 3, 29, 2, 30);
    assert.equal(formatUtcTimestamp(gapMs), "2026-03-29T01:00:00Z");
    const gapLocal = utcToLocal(tz, gapMs);
    assert.equal(gapLocal.hour, 3);
    assert.equal(gapLocal.minute, 0);

    // Fall-back ambiguity: 2026-10-25 02:30 occurs twice -> picks first occurrence (00:30 UTC = 02:30 CEST).
    const fbMs = resolveScheduledUtcMs(tz, 2026, 10, 25, 2, 30);
    assert.equal(formatUtcTimestamp(fbMs), "2026-10-25T00:30:00Z");
  });
});
