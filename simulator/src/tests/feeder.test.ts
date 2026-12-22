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
  monotonic?: () => number;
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
    monotonic: opts.monotonic,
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

    // Negative DST (Dublin): IST-1GMT0,M10.5.0,M3.5.0/1 (gap is at `end`, in March, NOT `start` in October).
    const dublin = parsePosixTz("IST-1GMT0,M10.5.0,M3.5.0/1");
    assert.ok(dublin);
    const dublinGapMs = resolveScheduledUtcMs(dublin, 2026, 3, 29, 1, 30);
    assert.equal(formatUtcTimestamp(dublinGapMs), "2026-03-29T01:00:00Z");
    const dublinGapLocal = utcToLocal(dublin, dublinGapMs);
    assert.equal(dublinGapLocal.hour, 2);
    assert.equal(dublinGapLocal.minute, 0);
    const dublinFbMs = resolveScheduledUtcMs(dublin, 2026, 10, 25, 1, 30);
    assert.equal(formatUtcTimestamp(dublinFbMs), "2026-10-25T00:30:00Z");
  });

  it("handles midnight catch-up, missed meal across midnight, and multi-day outage (§8.4)", () => {
    // Case A: entry at 23:55, power back at 00:05 -> runs within 15m catch-up window.
    const ctxA = setupFeeder();
    ctxA.setClock(Date.parse("2026-12-22T20:00:00Z"));
    ctxA.feeder.handleCommand(
      makeCmd(
        {
          command_id: "cmd_mid_ok01",
          type: "feeder.set_schedule",
          params: {
            timezone: "UTC0",
            entries: [{ entry_id: "late", time: "23:55", amount_g: 10 }],
          },
        },
        Date.parse("2026-12-22T20:00:00Z"),
      ),
    );
    ctxA.ackHead();
    ctxA.setClock(Date.parse("2026-12-23T00:05:00Z"));
    ctxA.feeder.tickSchedule();
    assert.equal(ctxA.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    assert.equal(ctxA.feeder.getOldestPendingEvent()?.data.entry_id, "late");

    // Case B: entry at 08:00, device off from Day 1 07:00 until Day 2 07:00 -> yesterday missed reported once.
    const ctxB = setupFeeder();
    ctxB.setClock(Date.parse("2026-12-22T06:00:00Z"));
    ctxB.feeder.handleCommand(
      makeCmd(
        {
          command_id: "cmd_miss_day1",
          type: "feeder.set_schedule",
          params: {
            timezone: "UTC0",
            entries: [{ entry_id: "morning", time: "08:00", amount_g: 10 }],
          },
        },
        Date.parse("2026-12-22T06:00:00Z"),
      ),
    );
    ctxB.ackHead();
    ctxB.setClock(Date.parse("2026-12-23T07:00:00Z"));
    ctxB.feeder.tickSchedule();
    assert.equal(ctxB.feeder.getPendingEventsCount(), 1);
    assert.equal(ctxB.feeder.getOldestPendingEvent()?.type, "feeder.skipped");
    assert.equal(ctxB.feeder.getOldestPendingEvent()?.data.reason, "missed");
    ctxB.ackHead();
    ctxB.feeder.tickSchedule();
    assert.equal(ctxB.feeder.getPendingEventsCount(), 0);

    // Case C: multi-day outage (Day 1 07:00 -> Day 5 09:00) -> emits AT MOST ONE skipped event.
    ctxB.setClock(Date.parse("2026-12-27T09:00:00Z"));
    ctxB.feeder.tickSchedule();
    assert.equal(ctxB.feeder.getPendingEventsCount(), 1);
    assert.equal(ctxB.feeder.getOldestPendingEvent()?.type, "feeder.skipped");
    assert.equal(ctxB.feeder.getOldestPendingEvent()?.data.reason, "missed");
    ctxB.ackHead();
    ctxB.feeder.tickSchedule();
    assert.equal(ctxB.feeder.getPendingEventsCount(), 0);
  });

  it("persists in_flight clear, event, and reply atomically on single save (§4.4, §8.5)", () => {
    const inner = new MemoryFeederStore();
    let saveCount = 0;
    let failOnSave = -1;
    const flakyStore = {
      load: () => inner.load(),
      save: (data: ReturnType<MemoryFeederStore["load"]>) => {
        saveCount += 1;
        if (saveCount === failOnSave) {
          throw new Error("Simulated power loss during save");
        }
        inner.save(data);
      },
    };

    const ctx = setupFeeder({ store: flakyStore as unknown as MemoryFeederStore, dispenseDurationMs: 0 });
    // Next saves during handleCommand: (1) startDispense saves in_flight + dispense_record,
    // (2) finish() saves in_flight=null + event + command_cache ONCE. Fail on save #2!
    failOnSave = saveCount + 2;
    assert.throws(
      () => ctx.feeder.handleCommand(makeCmd({ command_id: "cmd_atomic_001", params: { amount_g: 15 } })),
      /Simulated power loss/,
    );

    // Reloading underlying store MUST still have in_flight with command_id (never cleared without command_cache).
    const snapshot = inner.load();
    assert.ok(snapshot.in_flight);
    assert.equal(snapshot.in_flight?.command_id, "cmd_atomic_001");

    // Restart recovers cleanly and replay returns failed/interrupted without feeding again.
    failOnSave = -1;
    const recovered = new Feeder({
      deviceId: DEVICE_ID,
      store: inner,
      now: () => BASE_TIME + 5_000,
    });
    const replay = recovered.handleCommand(
      makeCmd({ command_id: "cmd_atomic_001", params: { amount_g: 15 } }, BASE_TIME + 5_000),
    ) as CommandReply;
    assert.equal(replay.status, "failed");
    assert.equal(replay.reason, "interrupted");
    assert.equal(replay.dispensed_g, null);
  });

  it("evicts multiple expired entries when command cache temporarily exceeds capacity", () => {
    const store = new MemoryFeederStore();
    const ctx = setupFeeder({ store, commandCacheCapacity: 32 });
    const data = store.load();
    // Seed 33 expired entries (simulating a reply written while cache was full during an async feed).
    for (let i = 0; i < 33; i += 1) {
      data.command_cache.push({
        command_id: `cmd_old_${String(i).padStart(4, "0")}`,
        expires_at_ms: BASE_TIME - 1000,
        reply: {
          aipap_version: "0.2",
          device_id: DEVICE_ID,
          command_id: `cmd_old_${String(i).padStart(4, "0")}`,
          at: formatUtcTimestamp(BASE_TIME - 2000),
          status: "done",
        },
      });
    }
    store.save(data);

    const feeder2 = new Feeder({
      deviceId: DEVICE_ID,
      store,
      now: () => BASE_TIME,
      commandCacheCapacity: 32,
      dispenseDurationMs: 0,
    });
    const res = feeder2.handleCommand(makeCmd({ command_id: "cmd_after_33", params: { amount_g: 10 } }));
    assert.equal(res, "async");
  });

  it("resets schedule progress on large backward clock jump without double-feeding on small jump", () => {
    // 1. Set schedule and run a meal in 2030, then correct clock back to 2026 -> next due meal runs.
    const ctx = setupFeeder();
    ctx.setClock(Date.parse("2030-05-01T08:00:00Z"));
    ctx.feeder.handleCommand(
      makeCmd(
        {
          command_id: "cmd_clock_2030",
          type: "feeder.set_schedule",
          params: {
            timezone: "UTC0",
            entries: [{ entry_id: "noon", time: "12:00", amount_g: 10 }],
          },
        },
        Date.parse("2030-05-01T08:00:00Z"),
      ),
    );
    ctx.ackHead();
    ctx.setClock(Date.parse("2030-05-01T12:00:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    ctx.ackHead();

    // Jump clock back from 2030 to 2026-12-22 11:00 -> reset happens, 12:00 runs!
    ctx.setClock(Date.parse("2026-12-22T11:00:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getPendingEventsCount(), 0);
    ctx.setClock(Date.parse("2026-12-22T12:00:00Z"));
    ctx.feeder.tickSchedule();
    assert.equal(ctx.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    assert.equal(ctx.feeder.getOldestPendingEvent()?.data.entry_id, "noon");

    // 2. Small backward clock correction (5s) after a 00:00 meal -> must NOT run again at 00:00.
    const ctxSmall = setupFeeder();
    ctxSmall.setClock(Date.parse("2026-12-22T23:50:00Z"));
    ctxSmall.feeder.handleCommand(
      makeCmd(
        {
          command_id: "cmd_mid_0000",
          type: "feeder.set_schedule",
          params: {
            timezone: "UTC0",
            entries: [{ entry_id: "midnight", time: "00:00", amount_g: 10 }],
          },
        },
        Date.parse("2026-12-22T23:50:00Z"),
      ),
    );
    ctxSmall.ackHead();
    ctxSmall.setClock(Date.parse("2026-12-23T00:00:00Z"));
    ctxSmall.feeder.tickSchedule();
    assert.equal(ctxSmall.feeder.getOldestPendingEvent()?.type, "feeder.dispensed");
    ctxSmall.ackHead();
    // Move clock back 5 seconds to 23:59:55, then forward to 00:00:00 again.
    ctxSmall.setClock(Date.parse("2026-12-22T23:59:55Z"));
    ctxSmall.feeder.tickSchedule();
    ctxSmall.setClock(Date.parse("2026-12-23T00:00:00Z"));
    ctxSmall.feeder.tickSchedule();
    assert.equal(ctxSmall.feeder.getPendingEventsCount(), 0);
  });
});

describe("Feeder clock jumps (§8.2) and schedule repeats (§8.4)", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  /** A device whose clock can jump while its monotonic timer cannot. */
  function setupJumpy() {
    let wall = BASE_TIME;
    let mono = 0;
    const ctx = setupFeeder({ now: () => wall, monotonic: () => mono });
    let ids = 0;
    let dispensed = 0;
    const drain = () => {
      let head = ctx.feeder.getOldestPendingEvent();
      while (head) {
        if (head.type === "feeder.dispensed") dispensed += 1;
        ctx.ackHead();
        head = ctx.feeder.getOldestPendingEvent();
      }
    };
    const send = (overrides: Record<string, unknown>) => {
      ids += 1;
      const command = makeCmd({ command_id: `cmd_jump_${String(ids).padStart(4, "0")}`, ...overrides }, wall);
      return { command, reply: ctx.feeder.handleCommand(command) };
    };
    return {
      ...ctx,
      send,
      feed: (amount_g: number) => send({ params: { amount_g } }),
      /** Real time passes. */
      elapse(ms: number) {
        wall += ms;
        mono += ms;
        ctx.feeder.tickSchedule();
        drain();
      },
      /** Only the clock moves. */
      jump(ms: number) {
        wall += ms;
        ctx.feeder.tickSchedule();
        drain();
      },
      elapseTo(iso: string) {
        this.elapse(Date.parse(iso) - wall);
      },
      schedule(time: string) {
        send({
          type: "feeder.set_schedule",
          params: { timezone: "UTC0", entries: [{ entry_id: "meal", time, amount_g: 10 }] },
        });
        drain();
      },
      dispensed: () => {
        drain();
        return dispensed;
      },
    };
  }

  const reason = (result: unknown) => (result as CommandReply).reason;

  it("does not free the daily limit when the clock jumps forward or back", () => {
    for (const jumpMs of [2 * DAY, -2 * DAY]) {
      const ctx = setupJumpy();
      for (let i = 0; i < 3; i += 1) ctx.feed(40);
      ctx.jump(jumpMs);
      assert.equal(ctx.feeder.getState().feeder.used_g, 120);
      assert.equal(reason(ctx.feed(5).reply), "daily_limit");
      // The window still ends 24 real hours after the dispenses, no earlier and no later.
      ctx.elapse(DAY - 1000);
      assert.equal(reason(ctx.feed(5).reply), "daily_limit");
      ctx.elapse(1000);
      assert.equal(ctx.feed(5).reply, "async");
    }
  });

  it("keeps command ids through a forward jump of the clock", () => {
    const ctx = setupJumpy();
    const first = ctx.feed(20);
    // Fill the cache of 32 (the limits command is in it too).
    for (let i = 0; i < 30; i += 1) ctx.feed(100);
    ctx.jump(DAY);
    for (let i = 0; i < 3; i += 1) assert.equal(reason(ctx.feed(100).reply), "busy");
    ctx.jump(-DAY);
    assert.equal((ctx.feeder.handleCommand(first.command) as CommandReply).status, "done");
    assert.equal(ctx.dispensed(), 1);
    // After its real lifetime an id can be evicted again.
    ctx.elapse(61_000);
    assert.equal(reason(ctx.feed(100).reply), "portion_limit");
  });

  it("moves the last run of an entry and the schedule time with the clock", () => {
    const ctx = setupJumpy();
    ctx.schedule("12:00");
    ctx.elapseTo("2026-12-22T12:00:00Z");
    assert.equal(ctx.dispensed(), 1);
    for (const jumpMs of [400 * DAY, -400 * DAY, -3 * HOUR, 3 * HOUR]) {
      ctx.jump(jumpMs);
      assert.equal(ctx.dispensed(), 1);
    }
    ctx.elapseTo("2026-12-23T12:00:00Z");
    assert.equal(ctx.dispensed(), 2);
  });

  it("does not repeat a meal when the clock is corrected by seconds around midnight", () => {
    for (const time of ["00:00", "23:59"]) {
      for (const seconds of [-30, -6, -3, 3, 6, 30]) {
        const label = `${time}, ${seconds}s`;
        const ctx = setupJumpy();
        ctx.schedule(time);
        const due = time === "00:00" ? "2026-12-23T00:00:00Z" : "2026-12-22T23:59:00Z";
        ctx.elapseTo(due);
        assert.equal(ctx.dispensed(), 1, label);
        ctx.jump(seconds * 1000);
        for (let i = 0; i < 3; i += 1) ctx.elapse(30_000);
        assert.equal(ctx.dispensed(), 1, label);
        // The next day's meal is not lost.
        ctx.elapseTo(new Date(Date.parse(due) + DAY).toISOString());
        assert.equal(ctx.dispensed(), 2, label);
      }
    }
  });
});

describe("Feeder restart after the clock was ahead (§8.2, §8.4)", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const at = (iso: string) => Date.parse(iso);

  /** A powered device: the clock and the monotonic timer move together until a restart. */
  function device(wallMs: number, clockSet = true) {
    let wall = wallMs;
    let mono = 0;
    let ids = 0;
    let dispensed = 0;
    const store = new MemoryFeederStore();
    const boot = () =>
      setupFeeder({ now: () => wall, monotonic: () => mono, store, withLimits: false, clockSet });
    let ctx = boot();
    const drain = () => {
      let head = ctx.feeder.getOldestPendingEvent();
      while (head) {
        if (head.type === "feeder.dispensed") dispensed += 1;
        ctx.ackHead();
        head = ctx.feeder.getOldestPendingEvent();
      }
    };
    const send = (overrides: Record<string, unknown>, issuedMs = wall) => {
      ids += 1;
      const commandId = `cmd_boot_${String(ids).padStart(4, "0")}`;
      const result = ctx.feeder.handleCommand(makeCmd({ command_id: commandId, ...overrides }, issuedMs));
      drain();
      return result === "async" ? "async" : (result?.reason ?? result?.status);
    };
    const elapse = (ms: number) => {
      wall += ms;
      mono += ms;
      ctx.feeder.tickSchedule();
      drain();
    };
    return {
      store,
      send,
      elapse,
      feeder: () => ctx.feeder,
      wall: () => wall,
      setLimits: (portion_max_g: number, daily_max_g: number) =>
        send({ type: "feeder.set_limits", params: { portion_max_g, daily_max_g } }),
      schedule: (time: string, amount_g: number) =>
        send({
          type: "feeder.set_schedule",
          params: { timezone: "UTC0", entries: [{ entry_id: "meal", time, amount_g }] },
        }),
      feed: (amount_g: number) => send({ params: { amount_g } }),
      elapseTo(ms: number) {
        while (wall < ms) elapse(Math.min(ms - wall, 60_000));
      },
      restart(nextWallMs: number) {
        wall = nextWallMs;
        mono = 0;
        ctx = boot();
        ctx.feeder.tickSchedule();
        drain();
      },
      used: () => ctx.feeder.getState().feeder.used_g,
      dispensed: () => dispensed,
    };
  }

  it("serves every following day after a restart with the right time", () => {
    for (const days of [2, 400]) {
      // The restart comes before or after today's meal time.
      for (const restart of ["2026-12-22T07:00:00Z", "2026-12-22T09:00:00Z"]) {
        const label = `${days} days, ${restart}`;
        const d = device(at("2026-12-22T06:00:00Z") + days * DAY);
        // Today's second meal needs room for two; otherwise the limit holds one meal a day.
        d.setLimits(30, at(restart) < at("2026-12-22T08:00:00Z") ? 60 : 30);
        d.schedule("08:00", 30);
        d.elapseTo(at("2026-12-22T08:00:00Z") + days * DAY);
        assert.equal(d.dispensed(), 1, label);

        d.restart(at(restart));
        assert.equal(d.dispensed(), 1, label);
        let expected = at(restart) < at("2026-12-22T08:00:00Z") ? 2 : 1;
        for (let day = 0; day <= 5; day += 1) {
          d.elapseTo(at("2026-12-22T23:00:00Z") + day * DAY);
          assert.equal(d.dispensed(), expected, `${label}, day ${day}`);
          expected += 1;
        }
      }
    }
  });

  it("holds the daily limit for 24 hours from the restart, no less and no more", () => {
    for (const days of [2, 400]) {
      const d = device(BASE_TIME + days * DAY);
      d.setLimits(40, 80);
      d.feed(40);
      d.elapse(2 * DAY);
      d.feed(40);
      d.feed(40);
      d.elapse(2 * DAY);
      d.feed(40);

      // Only the newest dispense counts again: the older ones were over before it.
      d.restart(BASE_TIME + HOUR);
      assert.equal(d.used(), 40);
      assert.equal(d.feed(40), "async");
      assert.equal(d.feed(5), "daily_limit");
      d.elapse(DAY - 1000);
      assert.equal(d.feed(5), "daily_limit");
      d.elapse(1000);
      assert.equal(d.used(), 0);
      assert.equal(d.feed(40), "async");
    }
  });

  it("frees command ids stored while the clock was ahead", () => {
    const d = device(BASE_TIME + 400 * DAY);
    d.setLimits(40, 200);
    // The gateway has the right time, so every command has expired for this device.
    for (let i = 0; i < 45; i += 1) d.send({ params: { amount_g: 10 } }, BASE_TIME);

    d.restart(BASE_TIME + HOUR);
    assert.equal(d.feed(10), "async");
  });

  it("treats the first valid time as the restart when the clock starts unset", () => {
    const store = new MemoryFeederStore();
    const data = store.load();
    data.dispense_records = [{ at_ms: BASE_TIME + 2 * DAY, amount_g: 40, source: "command" }];
    store.save(data);
    const { feeder } = setupFeeder({ store, withLimits: false, clockSet: false });
    assert.equal(store.load().dispense_records[0]!.at_ms, BASE_TIME + 2 * DAY);
    feeder.setClockUnset(false);
    assert.equal(store.load().dispense_records[0]!.at_ms, BASE_TIME);
  });

  it("leaves differences of up to an hour as they are", () => {
    const d = device(BASE_TIME + HOUR);
    d.setLimits(40, 40);
    d.feed(40);
    d.restart(BASE_TIME);
    assert.equal(d.store.load().dispense_records[0]!.at_ms, BASE_TIME + HOUR);
  });

  it("does not repeat a meal when a restart corrects the clock by seconds around midnight", () => {
    for (const time of ["00:00", "23:59"]) {
      for (const seconds of [-30, -6, -3, 3, 6, 30]) {
        const label = `${time}, ${seconds}s`;
        const due = at(time === "00:00" ? "2026-12-23T00:00:00Z" : "2026-12-22T23:59:00Z");
        const d = device(at("2026-12-22T23:00:00Z"));
        d.setLimits(40, 120);
        d.schedule(time, 10);
        d.elapseTo(due);
        assert.equal(d.dispensed(), 1, label);

        d.restart(due + seconds * 1000);
        for (let i = 0; i < 3; i += 1) d.elapse(30_000);
        assert.equal(d.dispensed(), 1, label);
        d.elapseTo(due + DAY);
        assert.equal(d.dispensed(), 2, label);
      }
    }
  });

  it("ignores only the previous run of an entry, not every run of it (§8.2)", () => {
    const d = device(at("2026-12-22T11:00:00Z"));
    d.setLimits(40, 40);
    d.schedule("12:00", 30);
    const data = d.store.load();
    const record = { amount_g: 30, source: "schedule" as const, entry_id: "meal" };
    // Two runs of one entry with the same age, as a restart can leave them.
    data.dispense_records = [
      { ...record, at_ms: d.wall() - 22 * HOUR },
      { ...record, at_ms: d.wall() - 22 * HOUR },
    ];
    d.store.save(data);
    d.restart(d.wall());
    d.elapseTo(at("2026-12-22T12:00:00Z"));
    assert.equal(d.dispensed(), 0);
  });
});
