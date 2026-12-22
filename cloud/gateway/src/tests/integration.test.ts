import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import Aedes from "aedes";
import {
  Feeder,
  FeederMqttClient,
  MemoryFeederStore,
  formatUtcTimestamp,
} from "../../../../simulator/dist/lib.js";
import { Authenticator } from "../auth.js";
import type { BrokerAdmin } from "../broker-admin.js";
import { canonicalizeJson, loadOrCreateSigningKey, randomSecret } from "../crypto.js";
import { GatewayDatabase } from "../db.js";
import { GatewayMqtt } from "../mqtt.js";
import { loadDeviceSchemas } from "../schemas.js";
import { createGatewayServer } from "../server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCHEMAS_DIR = path.join(REPO_ROOT, "schemas");

function generateTestCerts(dir: string): {
  caCert: Buffer;
  serverCert: Buffer;
  serverKey: Buffer;
} {
  const caKey = path.join(dir, "ca.key");
  const caCert = path.join(dir, "ca.crt");
  const serverKey = path.join(dir, "server.key");
  const serverCsr = path.join(dir, "server.csr");
  const serverCert = path.join(dir, "server.crt");
  const ext = path.join(dir, "ext.cnf");

  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", caKey]);
  execFileSync("openssl", [
    "req",
    "-x509",
    "-new",
    "-nodes",
    "-key",
    caKey,
    "-sha256",
    "-days",
    "7",
    "-subj",
    "/CN=AIPAP Test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-out",
    caCert,
  ]);
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", serverKey]);
  writeFileSync(
    ext,
    "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n",
  );
  execFileSync("openssl", ["req", "-new", "-key", serverKey, "-subj", "/CN=localhost", "-out", serverCsr]);
  execFileSync("openssl", [
    "x509",
    "-req",
    "-in",
    serverCsr,
    "-CA",
    caCert,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-out",
    serverCert,
    "-days",
    "7",
    "-sha256",
    "-extfile",
    ext,
  ]);

  return {
    caCert: readFileSync(caCert),
    serverCert: readFileSync(serverCert),
    serverKey: readFileSync(serverKey),
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

async function httpJson(
  baseUrl: string,
  method: string,
  pathname: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

describe("Cloud gateway + TLS MQTT broker + simulator integration", () => {
  it("enforces pairing, ACLs, replay, expiry, limits, offline buffering, grant isolation/revocation, and signed care events", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aipap-int-"));
    const certs = generateTestCerts(dir);
    const gatewayUser = "gateway";
    const gatewayPass = randomSecret(32);
    const ownerToken = randomSecret(32);

    const deviceCreds = new Map<string, string>();
    const brokerAdmin: BrokerAdmin = {
      async provisionDevice(deviceId, password) {
        deviceCreds.set(deviceId, password);
      },
      async revokeDevice(deviceId) {
        deviceCreds.delete(deviceId);
      },
    };

    // Start TLS 1.2+ Aedes MQTT broker enforcing per-device credentials and topic ACLs.
    const aedes = new (Aedes as unknown as new () => {
      handle: (stream: unknown) => void;
      authenticate: (
        client: { id: string },
        username: string | undefined,
        password: Buffer | undefined,
        cb: (err: Error | null, ok: boolean | null) => void,
      ) => void;
      authorizePublish: (
        client: { id: string } | null,
        packet: { topic: string },
        cb: (err: Error | null) => void,
      ) => void;
      authorizeSubscribe: (
        client: { id: string },
        sub: { topic: string },
        cb: (err: Error | null, sub: { topic: string } | null) => void,
      ) => void;
      close: (cb: () => void) => void;
    })();

    aedes.authenticate = (client, username, password, cb) => {
      const pw = password?.toString("utf8");
      if (username === gatewayUser && pw === gatewayPass) {
        return cb(null, true);
      }
      if (username && deviceCreds.get(username) === pw && client.id === username) {
        return cb(null, true);
      }
      return cb(Object.assign(new Error("Bad credentials"), { returnCode: 4 }), false);
    };
    aedes.authorizePublish = (client, packet, cb) => {
      if (!client) return cb(null);
      if (client.id.startsWith("aipap-gateway-")) {
        return /^aipap\/v0\/[^/]+\/(command|event\/ack)$/.test(packet.topic)
          ? cb(null)
          : cb(new Error("Gateway publish denied"));
      }
      const allowed = new RegExp(`^aipap/v0/${client.id}/(availability|description|state|event|reply)$`);
      return allowed.test(packet.topic) ? cb(null) : cb(new Error("Device publish denied"));
    };
    aedes.authorizeSubscribe = (client, sub, cb) => {
      if (client.id.startsWith("aipap-gateway-")) return cb(null, sub);
      const allowed = new RegExp(`^aipap/v0/${client.id}/(command|event/ack)$`);
      return allowed.test(sub.topic) ? cb(null, sub) : cb(new Error("Device subscribe denied"), null);
    };

    const tlsServer = createTlsServer(
      {
        cert: certs.serverCert,
        key: certs.serverKey,
        minVersion: "TLSv1.2",
      },
      (socket) => aedes.handle(socket),
    );
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", () => resolve()));
    const mqttPort = (tlsServer.address() as AddressInfo).port;
    const brokerUrl = `mqtts://127.0.0.1:${mqttPort}`;

    const schemas = loadDeviceSchemas(SCHEMAS_DIR);
    const signingKey = loadOrCreateSigningKey(path.join(dir, "gw-ed25519.pem"), "gw_test#1");
    const dbPath = path.join(dir, "gateway.sqlite");
    const db = new GatewayDatabase(dbPath);
    const mqtt = new GatewayMqtt({
      brokerUrl,
      username: gatewayUser,
      password: gatewayPass,
      caCert: certs.caCert,
      db,
      schemas,
      signingKey,
      brokerAdmin,
      useMosquittoDynsec: false,
    });
    await mqtt.waitUntilReady();

    let serverTimeMs = Date.now();
    const auth = new Authenticator(ownerToken, "usr_owner_01", db, () => serverTimeMs);
    const httpServer = createGatewayServer({
      db,
      mqtt,
      auth,
      schemas,
      signingKey,
      publicBrokerUrl: brokerUrl,
      caCertPem: certs.caCert.toString("utf8"),
      now: () => serverTimeMs,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const httpPort = (httpServer.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${httpPort}`;

    let sim1: FeederMqttClient | undefined;
    let sim2: FeederMqttClient | undefined;

    try {
      // 1. Pair two devices.
      const pair1 = await httpJson(baseUrl, "POST", "/v1/devices", ownerToken, { name: "Kitchen Feeder" });
      assert.equal(pair1.status, 201);
      const dev1Id = pair1.data.device_id as string;
      const dev1Pw = pair1.data.password as string;

      const pair2 = await httpJson(baseUrl, "POST", "/v1/devices", ownerToken, { name: "Bedroom Feeder" });
      assert.equal(pair2.status, 201);
      const dev2Id = pair2.data.device_id as string;
      const dev2Pw = pair2.data.password as string;

      // Assign exactly one pet to dev1 so care events are created (§10).
      const petRes = await httpJson(baseUrl, "PUT", `/v1/devices/${dev1Id}/pets`, ownerToken, {
        pet_ids: ["01JBA7Q9K2V3N4M5P6R7S8T9V0"],
      });
      assert.equal(petRes.status, 200);

      // Start virtual feeders with controllable clock for dev1.
      let sim1ClockMs = serverTimeMs;
      const feeder1 = new Feeder({
        deviceId: dev1Id,
        store: new MemoryFeederStore(),
        now: () => sim1ClockMs,
        dispenseDurationMs: 20,
      });
      sim1 = new FeederMqttClient({
        brokerUrl,
        password: dev1Pw,
        caCert: certs.caCert,
        feeder: feeder1,
        eventRetryMs: 500,
        scheduleTickMs: 200,
      });

      const feeder2 = new Feeder({
        deviceId: dev2Id,
        store: new MemoryFeederStore(),
        now: () => serverTimeMs,
        dispenseDurationMs: 20,
      });
      sim2 = new FeederMqttClient({
        brokerUrl,
        password: dev2Pw,
        caCert: certs.caCert,
        feeder: feeder2,
        eventRetryMs: 500,
        scheduleTickMs: 200,
      });

      await Promise.all([sim1.waitForConnect(), sim2.waitForConnect()]);

      // Wait for description/state/availability to be persisted by gateway.
      await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, ownerToken);
        return res.status === 200 && res.data.availability === "online" && res.data.description !== null && res.data.state !== null;
      });

      // 2. Set limits (40g portion, 100g daily).
      const limCmd = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_set_limits_01",
        type: "feeder.set_limits",
        params: { portion_max_g: 40, daily_max_g: 100 },
      });
      assert.equal(limCmd.status, 202);
      await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_set_limits_01`, ownerToken);
        return (st.data.reply as { status?: string } | null)?.status === "done";
      });

      // 3. Replay command with same id feeds only once.
      const feedRes1 = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_replay_feed_1",
        type: "feeder.feed",
        params: { amount_g: 20 },
      });
      assert.equal(feedRes1.status, 202);
      await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_replay_feed_1`, ownerToken);
        return (st.data.reply as { status?: string } | null)?.status === "done";
      });

      // Re-publish the exact same command directly over MQTT.
      await mqtt.publishCommand(feedRes1.data.command as Record<string, unknown>);
      await new Promise((r) => setTimeout(r, 150));

      const eventsAfterReplay = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/events`, ownerToken);
      const dispensedAfterReplay = (eventsAfterReplay.data.events as Array<{ type: string }>).filter(
        (e) => e.type === "feeder.dispensed",
      );
      assert.equal(dispensedAfterReplay.length, 1);

      // 4. Verify signed care event (§10) with Ed25519 + JCS.
      const careRes = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/care-events`, ownerToken);
      const careEvents = careRes.data.care_events as Array<Record<string, unknown>>;
      assert.equal(careEvents.length, 1);
      const care = careEvents[0]!;
      assert.equal(care.event_id, `dev:${dev1Id}:2`);
      const sigStr = care.signature as string;
      assert.ok(sigStr.startsWith("ed25519:"));
      const { signature: _sig, ...unsigned } = care;
      void _sig;
      const keyRes = await httpJson(baseUrl, "GET", "/v1/keys/gw_test%231");
      assert.equal(keyRes.status, 200);
      const validSig = verify(
        null,
        Buffer.from(canonicalizeJson(unsigned), "utf8"),
        keyRes.data.pem as string,
        Buffer.from(sigStr.slice("ed25519:".length), "base64url"),
      );
      assert.equal(validSig, true);

      // 5. Over-portion command is rejected by the device.
      const overRes = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_over_portion1",
        type: "feeder.feed",
        params: { amount_g: 50 },
      });
      assert.equal(overRes.status, 202);
      const overReply = await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_over_portion1`, ownerToken);
        return (st.data.reply as { status?: string; reason?: string } | null) ?? false;
      });
      assert.equal(overReply.status, "rejected");
      assert.equal(overReply.reason, "portion_limit");

      // 6. Expired command is rejected by the device.
      sim1ClockMs = serverTimeMs + 120_000; // device clock ahead of command's 60s TTL
      const expRes = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_expired_00001",
        type: "feeder.feed",
        expires_in_s: 60,
        params: { amount_g: 10 },
      });
      assert.equal(expRes.status, 202);
      const expReply = await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_expired_00001`, ownerToken);
        return (st.data.reply as { status?: string; reason?: string } | null) ?? false;
      });
      assert.equal(expReply.status, "rejected");
      assert.equal(expReply.reason, "expired");
      sim1ClockMs = serverTimeMs;

      // 7. Temporary helper grant: isolation, actor spoofing refusal, clamping, expiry, revocation.
      const grantExpires = formatUtcTimestamp(serverTimeMs + 3600_000);
      const grantRes = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "usr_sitter_001",
        device_ids: [dev1Id],
        actions: ["read", "feed"],
        expires_at: grantExpires,
      });
      assert.equal(grantRes.status, 201);
      const grantId = grantRes.data.grant_id as string;
      const helperToken = grantRes.data.token as string;

      // Helper sees ONLY dev1Id, never dev2Id.
      const helperList = await httpJson(baseUrl, "GET", "/v1/devices", helperToken);
      assert.equal(helperList.status, 200);
      const visibleIds = (helperList.data.devices as Array<{ device_id: string }>).map((d) => d.device_id);
      assert.deepEqual(visibleIds, [dev1Id]);

      // Foreign device returns 404 on device, events, and commands.
      assert.equal((await httpJson(baseUrl, "GET", `/v1/devices/${dev2Id}`, helperToken)).status, 404);
      assert.equal((await httpJson(baseUrl, "GET", `/v1/devices/${dev2Id}/events`, helperToken)).status, 404);
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev2Id}/commands`, helperToken, {
            type: "feeder.feed",
            params: { amount_g: 10 },
          })
        ).status,
        404,
      );

      // Helper cannot change limits or spoof actor.
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, helperToken, {
            type: "feeder.set_limits",
            params: { portion_max_g: 60, daily_max_g: 200 },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, helperToken, {
            type: "feeder.feed",
            actor: { type: "owner", id: "usr_fake_0001" },
            params: { amount_g: 10 },
          })
        ).status,
        400,
      );

      // Revoke grant -> immediately stops working on reads and feeds.
      const revRes = await httpJson(baseUrl, "DELETE", `/v1/grants/${grantId}`, ownerToken);
      assert.equal(revRes.status, 200);
      assert.equal((await httpJson(baseUrl, "GET", "/v1/devices", helperToken)).status, 401);
      assert.equal((await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, helperToken)).status, 401);
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, helperToken, {
            type: "feeder.feed",
            params: { amount_g: 10 },
          })
        ).status,
        401,
      );

      // Helper command expiry is clamped to grant expiry (§6).
      const shortGrantExpires = formatUtcTimestamp(serverTimeMs + 15_000);
      const shortGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "usr_sitter_002",
        device_ids: [dev1Id],
        actions: ["read", "feed"],
        expires_at: shortGrantExpires,
      });
      assert.equal(shortGrant.status, 201);
      const shortToken = shortGrant.data.token as string;
      const clampedCmd = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, shortToken, {
        type: "feeder.feed",
        expires_in_s: 60,
        params: { amount_g: 5 },
      });
      assert.equal(clampedCmd.status, 202);
      assert.equal(clampedCmd.data.expires_at, shortGrantExpires);
      await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/${clampedCmd.data.command_id as string}`, ownerToken);
        return (st.data.reply as { status?: string } | null)?.status === "done";
      });

      // Expired grant immediately stops working (§6).
      serverTimeMs += 20_000;
      sim1ClockMs = serverTimeMs;
      assert.equal((await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, shortToken)).status, 401);

      // Assigning 2 pets creates NO care event for subsequent dispenses (§10).
      await httpJson(baseUrl, "PUT", `/v1/devices/${dev1Id}/pets`, ownerToken, {
        pet_ids: ["01JBA7Q9K2V3N4M5P6R7S8T9V0", "01JBA7Q9K2V3N4M5P6R7S8T9V1"],
      });

      // 8. Scheduled feeding runs while gateway MQTT is offline, then drains without duplicates.
      const nowDate = new Date(sim1ClockMs + 60_000);
      const hh = String(nowDate.getUTCHours()).padStart(2, "0");
      const mm = String(nowDate.getUTCMinutes()).padStart(2, "0");
      const schRes = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_set_sched_001",
        type: "feeder.set_schedule",
        params: {
          timezone: "UTC0",
          entries: [{ entry_id: "meal1", time: `${hh}:${mm}`, amount_g: 15 }],
        },
      });
      assert.equal(schRes.status, 202);
      await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_set_sched_001`, ownerToken);
        return (st.data.reply as { status?: string } | null)?.status === "done";
      });
      await waitFor(() => feeder1.getPendingEventsCount() === 0);

      // Disconnect gateway from MQTT (simulates gateway outage!).
      await mqtt.close();

      // Advance feeder clock to scheduled time and run offline schedule tick.
      sim1ClockMs += 65_000;
      feeder1.tickSchedule(sim1ClockMs);
      await feeder1.waitForIdle();
      assert.equal(feeder1.getPendingEventsCount(), 1);
      const offlineSeq = feeder1.getOldestPendingEvent()!.seq;

      // Reconnect gateway -> queued event arrives and is acked once without duplicates.
      const mqtt2 = new GatewayMqtt({
        brokerUrl,
        username: gatewayUser,
        password: gatewayPass,
        caCert: certs.caCert,
        db,
        schemas,
        signingKey,
        brokerAdmin,
        useMosquittoDynsec: false,
      });
      await mqtt2.waitUntilReady();

      await waitFor(async () => feeder1.getPendingEventsCount() === 0, 5000);
      // Duplicate delivery check: directly confirm DB holds exactly one row for offlineSeq.
      const evAfterReconnect = db.listEvents(dev1Id, offlineSeq - 1, 10);
      assert.equal(evAfterReconnect.length, 1);
      assert.equal(evAfterReconnect[0]!.type, "feeder.dispensed");

      // Multi-pet device did not create a care event for the offline scheduled meal.
      assert.equal(db.listCareEvents(dev1Id).length, 2); // only the 2 single-pet dispenses earlier (replay + helper)

      // Re-insert same event directly via SQLite method -> ignored (no dupes).
      const dupInsert = db.insertEvent(
        dev1Id,
        offlineSeq,
        evAfterReconnect[0]!.occurred_at,
        evAfterReconnect[0]!.type,
        evAfterReconnect[0]!.payload_json,
        formatUtcTimestamp(serverTimeMs),
      );
      assert.equal(dupInsert, false);
      await mqtt2.close();

      // 8b. Regression tests for PR #3 review items (1, 2, 3, 6, 8, 9, 10).
      // Item 1: Late retry after expiry returns stored command without publishing; conflicts give 409.
      const lateRetry = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_replay_feed_1",
        type: "feeder.feed",
        params: { amount_g: 20 },
      });
      assert.equal(lateRetry.status, 200);
      assert.equal(lateRetry.data.replayed, true);
      assert.equal((lateRetry.data.reply as { status?: string } | null)?.status, "done");

      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
            command_id: "cmd_replay_feed_1",
            type: "feeder.feed",
            params: { amount_g: 25 },
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev2Id}/commands`, ownerToken, {
            command_id: "cmd_replay_feed_1",
            type: "feeder.feed",
            params: { amount_g: 20 },
          })
        ).status,
        409,
      );

      // Item 8: feed-only helper can read own command (200) but not owner's (403).
      const feedOnlyGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "usr_feedonly_1",
        device_ids: [dev1Id],
        actions: ["feed"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(feedOnlyGrant.status, 201);
      const feedOnlyToken = feedOnlyGrant.data.token as string;
      const feedOnlyGrantId = feedOnlyGrant.data.grant_id as string;
      // Same command_id as owner's command -> 409 (different actor).
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, feedOnlyToken, {
            command_id: "cmd_replay_feed_1",
            type: "feeder.feed",
            params: { amount_g: 20 },
          })
        ).status,
        409,
      );
      // Owner's command status -> 403 for feed-only helper.
      assert.equal(
        (await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_replay_feed_1`, feedOnlyToken)).status,
        403,
      );
      // Own command status -> 200 (after connecting mqtt3 below, or verify on offline 503 first!).

      // Item 10: Strict UTC timestamp validation for grants.
      for (const badTs of ["2027-01-01 00:00:00", "2027-01-01T00:00:00+02:00", "2026-02-30T00:00:00Z"]) {
        assert.equal(
          (
            await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
              helper_id: "usr_bad_ts_01",
              device_ids: [dev1Id],
              actions: ["read"],
              expires_at: badTs,
            })
          ).status,
          400,
        );
      }

      // Item 2: Broker down -> helper feed gets 503, stores nothing -> revoke -> broker up -> nothing published.
      const offlineCmdRes = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, feedOnlyToken, {
        command_id: "cmd_while_down_1",
        type: "feeder.feed",
        params: { amount_g: 5 },
      });
      assert.equal(offlineCmdRes.status, 503);
      assert.equal(db.getCommand("cmd_while_down_1"), undefined);
      await httpJson(baseUrl, "DELETE", `/v1/grants/${feedOnlyGrantId}`, ownerToken);

      // Reconnect gateway as mqtt3 and start httpServer3 to test items 3, 6, 8 (own cmd), and 9.
      const mqtt3 = new GatewayMqtt({
        brokerUrl,
        username: gatewayUser,
        password: gatewayPass,
        caCert: certs.caCert,
        db,
        schemas,
        signingKey,
        brokerAdmin,
        useMosquittoDynsec: false,
      });
      await mqtt3.waitUntilReady();

      const httpServer3 = createGatewayServer({
        db,
        mqtt: mqtt3,
        auth,
        schemas,
        signingKey,
        publicBrokerUrl: brokerUrl,
        caCertPem: certs.caCert.toString("utf8"),
        now: () => serverTimeMs,
      });
      await new Promise<void>((resolve) => httpServer3.listen(0, "127.0.0.1", () => resolve()));
      const baseUrl3 = `http://127.0.0.1:${(httpServer3.address() as AddressInfo).port}`;

      try {
        // Confirm nothing was published for cmd_while_down_1 after broker came back.
        await new Promise((r) => setTimeout(r, 150));
        const evAfterUp = await httpJson(baseUrl3, "GET", `/v1/devices/${dev1Id}/events`, ownerToken);
        assert.equal(
          (evAfterUp.data.events as Array<{ data?: { command_id?: string } }>).some(
            (e) => e.data?.command_id === "cmd_while_down_1",
          ),
          false,
        );

        // Item 8: feed-only helper CAN read own command status (200).
        const fo2 = await httpJson(baseUrl3, "POST", "/v1/grants", ownerToken, {
          helper_id: "usr_feedonly_2",
          device_ids: [dev1Id],
          actions: ["feed"],
          expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
        });
        const fo2Token = fo2.data.token as string;
        const fo2Cmd = await httpJson(baseUrl3, "POST", `/v1/devices/${dev1Id}/commands`, fo2Token, {
          command_id: "cmd_fo2_own_001",
          type: "feeder.feed",
          params: { amount_g: 5 },
        });
        assert.equal(fo2Cmd.status, 202);
        assert.equal(
          (await httpJson(baseUrl3, "GET", `/v1/devices/${dev1Id}/commands/cmd_fo2_own_001`, fo2Token)).status,
          200,
        );
        await waitFor(async () => {
          const st = await httpJson(baseUrl3, "GET", `/v1/devices/${dev1Id}/commands/cmd_fo2_own_001`, fo2Token);
          return Boolean(st.data.reply);
        });

        // Item 3: Receiver accepts extra fields, aipap_version 0.3, and unknown event type without blocking queue.
        assert.equal(
          schemas.description({
            aipap_version: "0.3",
            device_id: dev1Id,
            firmware: { name: "sim", version: "1.0.0", extra: true },
            capabilities: { feeder: { step_g: 5, ceiling: { portion_max_g: 60, daily_max_g: 200 }, schedule_max_entries: 8, sensing: "motor", hopper_g: 1500 } },
            new_field: "ignored",
          }),
          true,
        );
        assert.equal(
          schemas.state({
            aipap_version: "0.3",
            device_id: dev1Id,
            at: formatUtcTimestamp(serverTimeMs),
            clock: "ok",
            events_pending: 0,
            events_dropped: 0,
            feeder: {
              limits: { portion_max_g: 40, daily_max_g: 120, extra_limit: true },
              used_g: 0,
              schedule: {
                timezone: "UTC0",
                extra_sched: true,
                entries: [{ entry_id: "m1", time: "08:00", amount_g: 20, extra_entry: true }],
              },
              food: "ok",
              fault: null,
            },
            extra: 123,
          }),
          true,
        );
        assert.equal(
          schemas.reply({
            aipap_version: "0.3",
            device_id: dev1Id,
            command_id: "cmd_future_0001",
            at: formatUtcTimestamp(serverTimeMs),
            status: "done",
            extra: "ok",
          }),
          true,
        );
        // Commands stay strictly 0.2 with no unknown fields.
        assert.equal(
          schemas.command({
            aipap_version: "0.3",
            device_id: dev1Id,
            command_id: "cmd_future_0002",
            type: "feeder.feed",
            actor: { type: "owner", id: "usr_owner_01" },
            issued_at: formatUtcTimestamp(serverTimeMs),
            expires_at: formatUtcTimestamp(serverTimeMs + 60_000),
            params: { amount_g: 10 },
          }),
          false,
        );

        // Publish a 0.3 event with extra fields + unknown type and verify gateway stores & acks it,
        // then the next event still arrives!
        const ackedSeqs: number[] = [];
        const testDeviceMqtt = await import("mqtt").then((m) =>
          m.default.connect(brokerUrl, {
            protocolVersion: 4,
            clientId: dev1Id,
            username: dev1Id,
            password: dev1Pw,
            ca: certs.caCert,
            rejectUnauthorized: true,
            clean: true,
          }),
        );
        await sim1?.close(false);
        sim1 = undefined;
        await new Promise<void>((res, rej) => {
          testDeviceMqtt.once("connect", () => {
            testDeviceMqtt.subscribe(`aipap/v0/${dev1Id}/event/ack`, { qos: 1 }, (err) => (err ? rej(err) : res()));
          });
        });
        testDeviceMqtt.on("message", (_t, buf) => {
          const ack = JSON.parse(buf.toString("utf8")) as { seq: number };
          ackedSeqs.push(ack.seq);
        });

        testDeviceMqtt.publish(
          `aipap/v0/${dev1Id}/event`,
          JSON.stringify({
            aipap_version: "0.3",
            device_id: dev1Id,
            seq: 901,
            occurred_at: formatUtcTimestamp(serverTimeMs),
            type: "feeder.filter_replaced",
            data: { filter_id: "flt_01" },
            extra_top_field: true,
          }),
          { qos: 1 },
        );
        testDeviceMqtt.publish(
          `aipap/v0/${dev1Id}/event`,
          JSON.stringify({
            aipap_version: "0.2",
            device_id: dev1Id,
            seq: 902,
            occurred_at: formatUtcTimestamp(serverTimeMs),
            type: "tracker.zone",
            data: { zone_id: "home", transition: "enter" },
          }),
          { qos: 1 },
        );
        await waitFor(() => ackedSeqs.includes(901) && ackedSeqs.includes(902), 5000);
        await new Promise<void>((res) => testDeviceMqtt.end(false, {}, () => res()));

        // Item 9: Owner sees tracker.zone; helper with read access does NOT.
        const ownerEvs = await httpJson(baseUrl3, "GET", `/v1/devices/${dev1Id}/events?since_seq=900`, ownerToken);
        assert.equal((ownerEvs.data.events as Array<{ seq: number }>).length, 2);
        const readerGrant = await httpJson(baseUrl3, "POST", "/v1/grants", ownerToken, {
          helper_id: "usr_reader_001",
          device_ids: [dev1Id],
          actions: ["read"],
          expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
        });
        const readerEvs = await httpJson(
          baseUrl3,
          "GET",
          `/v1/devices/${dev1Id}/events?since_seq=900`,
          readerGrant.data.token as string,
        );
        assert.deepEqual(
          (readerEvs.data.events as Array<{ seq: number; type: string }>).map((e) => e.type),
          ["feeder.filter_replaced"],
        );

        // Round 2 item A: slow-body helper request revoked mid-body returns 401 and stores nothing.
        const slowGrant = await httpJson(baseUrl3, "POST", "/v1/grants", ownerToken, {
          helper_id: "usr_slow_0001",
          device_ids: [dev1Id],
          actions: ["read", "feed"],
          expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
        });
        const slowToken = slowGrant.data.token as string;
        const slowGrantId = slowGrant.data.grant_id as string;
        const slowPayload = JSON.stringify({
          command_id: "cmd_slow_revoked1",
          type: "feeder.feed",
          params: { amount_g: 5 },
        });
        const { request: httpRequest } = await import("node:http");
        const slowStatus = await new Promise<number>((resolve, reject) => {
          const req = httpRequest(
            `${baseUrl3}/v1/devices/${dev1Id}/commands`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${slowToken}`,
                "content-type": "application/json",
                "content-length": Buffer.byteLength(slowPayload),
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", reject);
          req.write(slowPayload.slice(0, Math.floor(slowPayload.length / 2)));
          setTimeout(async () => {
            try {
              await httpJson(baseUrl3, "DELETE", `/v1/grants/${slowGrantId}`, ownerToken);
              req.end(slowPayload.slice(Math.floor(slowPayload.length / 2)));
            } catch (err) {
              reject(err);
            }
          }, 30);
        });
        assert.equal(slowStatus, 401);
        assert.equal(db.getCommand("cmd_slow_revoked1"), undefined);

        // Item 6: Atomic transaction between events and care_events.
        assert.throws(() => {
          const fakeDb = new GatewayDatabase(path.join(dir, "tx-test.sqlite"));
          fakeDb.createDevice(dev1Id, "TxTest", formatUtcTimestamp(serverTimeMs));
          // Use a corrupt/missing FK pet failure simulation via invalid NOT NULL?
          // Use empty device_id violation in care_events FK to force rollback of events too!
          fakeDb.insertEventWithCareEvent(
            {
              deviceId: dev1Id,
              seq: 1,
              occurredAt: formatUtcTimestamp(serverTimeMs),
              type: "feeder.dispensed",
              payloadJson: "{}",
              receivedAt: formatUtcTimestamp(serverTimeMs),
            },
            {
              eventId: `dev:${dev1Id}:1`,
              deviceId: "dev_missing_fk_01", // violates FOREIGN KEY(device_id)
              petId: "pet_1",
              occurredAt: formatUtcTimestamp(serverTimeMs),
              payloadJson: "{}",
              createdAt: formatUtcTimestamp(serverTimeMs),
            },
          );
        });
        const txCheck = new GatewayDatabase(path.join(dir, "tx-test.sqlite"));
        assert.equal(txCheck.listEvents(dev1Id).length, 0, "event insert must roll back if care_event insert fails");
        txCheck.close();
      } finally {
        httpServer3.close();
        await mqtt3.close();
      }

      // 9. Static check: cloud/compose.yaml exposes no ports by default and has no default passwords.
      const composeText = readFileSync(path.join(REPO_ROOT, "cloud", "compose.yaml"), "utf8");
      const composeLines = composeText
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"));
      assert.equal(
        composeLines.some((line) => /^\s*ports\s*:/.test(line)),
        false,
        "compose.yaml must not expose ports by default",
      );
      for (const line of composeLines) {
        const kv = /^\s*([A-Z0-9_]+)\s*:\s*(.+)$/.exec(line);
        if (!kv) continue;
        const [, key, rawVal] = kv;
        if (!/(PASSWORD|TOKEN|SECRET)/.test(key!) || key!.endsWith("_FILE")) continue;
        assert.match(
          rawVal!.trim(),
          /^\$\{[A-Z0-9_]+:-\}$/,
          `compose.yaml key ${key} must not have a default password/token value`,
        );
      }
    } finally {
      await sim1?.close(false);
      await sim2?.close(false);
      await mqtt.close();
      httpServer.close();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
      await new Promise<void>((resolve) => aedes.close(() => resolve()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
