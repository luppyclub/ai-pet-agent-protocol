import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Aedes from "aedes";
import mqtt from "mqtt";
import { Authenticator } from "../auth.js";
import type { BrokerAdmin } from "../broker-admin.js";
import { loadOrCreateSigningKey, randomSecret, sha256Hex } from "../crypto.js";
import { GatewayDatabase } from "../db.js";
import { GatewayMqtt, formatUtcTimestamp } from "../mqtt.js";
import {
  BRIDGED_CONFORMANCE_LABEL,
  PETLIBRO_OFFLINE_AFTER_MS,
  PetlibroBridge,
  derivePetlibroDeviceId,
  startPetlibroBridge,
} from "../petlibro-bridge.js";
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

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 30));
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

function parseToolJson(result: unknown): Record<string, unknown> {
  const r = result as { content: Array<{ type: string; text: string }> };
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

async function connectMcpClient(baseUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: "aipap-bridge-test", version: "0.0.1" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

type TestAedes = {
  handle: (stream: unknown) => void;
  on: (
    event: "publish",
    listener: (packet: { topic: string }, client: { id: string } | null) => void,
  ) => void;
  close: (cb: () => void) => void;
};

function createTestAedes(): TestAedes {
  return new (Aedes as unknown as new () => TestAedes)();
}

describe("Petlibro read-only local MQTT bridge (not tested on real hardware)", () => {
  it("ingests documented messages once, marks bridged/not conformant, and rejects commands", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "aipap-petlibro-bridge-"));
    const certs = generateTestCerts(tempDir);
    const dbPath = path.join(tempDir, "gateway.sqlite");
    const fixedNowMs = Date.parse("2026-12-22T12:00:00Z");

    // 1. Native AIPAP TLS MQTT broker
    const aipapAedes = createTestAedes();
    const aipapBrokerServer = createTlsServer(
      { cert: certs.serverCert, key: certs.serverKey, minVersion: "TLSv1.2" },
      (socket) => aipapAedes.handle(socket),
    );
    const aipapPublishes: string[] = [];
    aipapAedes.on("publish", (packet) => {
      if (!packet.topic.startsWith("$SYS/")) {
        aipapPublishes.push(packet.topic);
      }
    });
    await new Promise<void>((resolve) => aipapBrokerServer.listen(0, "127.0.0.1", resolve));
    const aipapPort = (aipapBrokerServer.address() as AddressInfo).port;
    const aipapBrokerUrl = `mqtts://127.0.0.1:${aipapPort}`;

    // 2. Local plaintext MQTT broker (matches petlibro-local port 1883 behavior)
    const petlibroAedes = createTestAedes();
    const petlibroBrokerServer = createTcpServer((socket) => petlibroAedes.handle(socket));
    const bridgePublishes: string[] = [];
    petlibroAedes.on("publish", (packet, client) => {
      if (client && client.id.startsWith("aipap-petlibro-bridge-")) {
        bridgePublishes.push(packet.topic);
      }
    });
    await new Promise<void>((resolve) => petlibroBrokerServer.listen(0, "127.0.0.1", resolve));
    const petlibroPort = (petlibroBrokerServer.address() as AddressInfo).port;
    const petlibroBrokerUrl = `mqtt://127.0.0.1:${petlibroPort}`;

    const ownerToken = randomSecret(32);
    const revokedDevices: string[] = [];
    const brokerAdmin: BrokerAdmin = {
      async provisionDevice() {},
      async revokeDevice(id: string) {
        revokedDevices.push(id);
      },
    };

    const schemas = loadDeviceSchemas(SCHEMAS_DIR);
    const signingKey = loadOrCreateSigningKey(path.join(tempDir, "ed25519.pem"), "gw_test#1");
    let db = new GatewayDatabase(dbPath);
    const gwMqtt = new GatewayMqtt({
      brokerUrl: aipapBrokerUrl,
      username: "gateway",
      password: randomSecret(24),
      caCert: certs.caCert,
      db,
      schemas,
      signingKey,
      brokerAdmin,
      useMosquittoDynsec: false,
      now: () => fixedNowMs,
    });
    await gwMqtt.waitUntilReady();

    let bridge = new PetlibroBridge({
      brokerUrl: petlibroBrokerUrl,
      db,
      now: () => fixedNowMs,
    });
    await bridge.waitUntilReady();

    const auth = new Authenticator(ownerToken, "usr_owner_test", db, () => fixedNowMs);
    const server = createGatewayServer({
      db,
      mqtt: gwMqtt,
      auth,
      schemas,
      signingKey,
      publicBrokerUrl: aipapBrokerUrl,
      caCertPem: certs.caCert.toString("utf8"),
      ownerId: "usr_owner_test",
      now: () => fixedNowMs,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Simulated feeder publisher matching smcneece/petlibro-local docs/mqtt-protocol.md
    const model = "PLAF103";
    const serial = "AF01TEST000001";
    const bridgedDeviceId = derivePetlibroDeviceId(model, serial);
    const feederPub = mqtt.connect(petlibroBrokerUrl, { clientId: serial, protocolVersion: 4 });
    await new Promise<void>((resolve, reject) => {
      feederPub.once("connect", () => resolve());
      feederPub.once("error", reject);
    });

    const pub = (channel: "heart" | "event", body: Record<string, unknown>) =>
      new Promise<void>((resolve, reject) => {
        feederPub.publish(
          `dl/${model}/${serial}/device/${channel}/post`,
          JSON.stringify(body),
          { qos: 1 },
          (err) => (err ? reject(err) : resolve()),
        );
      });

    let assistantClient: Client | null = null;
    try {
      // Messages modeled on petlibro-local docs/mqtt-protocol.md (not live captures).
      // 1. DEVICE_START_EVENT (mac MUST NOT leak into device description)
      await pub("event", {
        cmd: "DEVICE_START_EVENT",
        msgId: "start_001",
        ts: fixedNowMs - 120_000,
        success: true,
        pid: model,
        hardwareVersion: "1.0.0",
        softwareVersion: "1.1.15",
        mac: "00:11:22:33:44:55",
      });

      const deviceRes = await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}`, ownerToken);
        return res.status === 200 ? res : false;
      });
      assert.equal(deviceRes.data.bridged, true);
      assert.equal(deviceRes.data.read_only, true);
      assert.equal(deviceRes.data.conformance, BRIDGED_CONFORMANCE_LABEL);
      assert.equal(deviceRes.data.availability, "online");
      assert.ok(!JSON.stringify(deviceRes.data).includes(serial));
      assert.ok(!JSON.stringify(deviceRes.data).includes("00:11:22:33:44:55"));
      const desc = deviceRes.data.description as Record<string, unknown>;
      assert.equal(desc.conformance, BRIDGED_CONFORMANCE_LABEL);
      assert.equal(desc.bridged, true);
      assert.equal(desc.read_only, true);
      assert.equal((desc.firmware as Record<string, unknown>).version, "1.1.15");
      assert.equal((desc.bridge as Record<string, unknown>).hardware_tested, false);
      assert.equal((desc.bridge as Record<string, unknown>).tls, false);

      // Assign one pet to verify no gateway-signed care events are fabricated for bridged devices.
      const petRes = await httpJson(baseUrl, "PUT", `/v1/devices/${bridgedDeviceId}/pets`, ownerToken, {
        pet_ids: ["pet_milo"],
      });
      assert.equal(petRes.status, 200);

      // 2. HEARTBEAT updates clock; unset/invalid ts becomes clock: "unset", at: null.
      const hbTs = fixedNowMs - 60_000;
      await pub("heart", { cmd: "HEARTBEAT", count: 1, rssi: -48, wifiType: 1, ts: hbTs });
      await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}`, ownerToken);
        return (res.data.state as Record<string, unknown>)?.at === formatUtcTimestamp(hbTs);
      });

      await pub("heart", { cmd: "HEARTBEAT", count: 2, rssi: -48, wifiType: 1, ts: 1000 });
      await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}`, ownerToken);
        return (res.data.state as Record<string, unknown>)?.clock === "unset";
      });
      const unsetState = (
        await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}`, ownerToken)
      ).data.state as Record<string, unknown>;
      assert.equal(unsetState.at, null);
      assert.equal(unsetState.conformance, BRIDGED_CONFORMANCE_LABEL);

      // 3. ATTR_PUSH_EVENT: surplusGrain true -> false -> false emits food_low once.
      await pub("event", { cmd: "ATTR_PUSH_EVENT", msgId: "attr_1", ts: hbTs + 1000, surplusGrain: true });
      await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}`, ownerToken);
        return ((res.data.state as Record<string, unknown>)?.feeder as Record<string, unknown>)?.food === "ok";
      });
      await pub("event", { cmd: "ATTR_PUSH_EVENT", msgId: "attr_2", ts: hbTs + 2000, surplusGrain: false });
      await pub("event", { cmd: "ATTR_PUSH_EVENT", msgId: "attr_2", ts: hbTs + 2000, surplusGrain: false });
      await pub("event", { cmd: "ATTR_PUSH_EVENT", msgId: "attr_3", ts: hbTs + 3000, surplusGrain: false });

      // 4. GRAIN_OUTPUT_EVENT: progress & zero & linkId ignored; completed stored ONCE.
      const feedTs = fixedNowMs - 10_000;
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_sched_001",
        execStep: "GRAIN_START",
        finished: false,
        actualGrainNum: 0,
        type: 1,
        planId: 101,
        ts: feedTs - 1000,
      });
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_zero_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 0,
        type: 1,
        planId: 101,
        ts: feedTs,
      });
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_echo_001",
        linkId: "cloud_echo_123",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 2,
        type: 2,
        ts: feedTs,
      });
      // Completed scheduled feed sent twice (exact duplicate + retry with new ts)
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_sched_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 2,
        type: 1,
        planId: 101,
        ts: feedTs,
      });
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_sched_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 2,
        type: 1,
        planId: 101,
        ts: feedTs,
      });
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_sched_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 2,
        type: 1,
        planId: 101,
        ts: feedTs + 5000,
      });
      // Completed physical button feed
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_btn_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 1,
        type: 3,
        ts: feedTs + 8000,
      });

      const eventsRes = await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}/events`, ownerToken);
        const evs = res.data.events as Array<Record<string, unknown>>;
        return evs.length >= 3 ? evs : false;
      });
      // Give duplicates time to arrive and confirm no extras were written.
      await new Promise((r) => setTimeout(r, 150));
      const allEvents = (
        await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}/events`, ownerToken)
      ).data.events as Array<Record<string, unknown>>;

      const foodLow = allEvents.filter((e) => e.type === "feeder.food_low");
      const dispensed = allEvents.filter((e) => e.type === "feeder.dispensed");
      assert.equal(eventsRes.length, 3);
      assert.equal(foodLow.length, 1);
      assert.equal(dispensed.length, 2);

      const schedData = dispensed[0]!.data as Record<string, unknown>;
      assert.equal(schedData.source, "schedule");
      assert.equal(schedData.entry_id, "101");
      assert.equal(schedData.portions, 2);
      assert.equal(schedData.amount_g, null);
      assert.equal(schedData.measurement, null);
      assert.equal(schedData.bridged, true);
      assert.equal(schedData.conformance, BRIDGED_CONFORMANCE_LABEL);

      const btnData = dispensed[1]!.data as Record<string, unknown>;
      assert.equal(btnData.source, "button");
      assert.equal(btnData.portions, 1);

      // No gateway-signed care events for unauthenticated bridged devices.
      const careRes = await httpJson(
        baseUrl,
        "GET",
        `/v1/devices/${bridgedDeviceId}/care-events`,
        ownerToken,
      );
      assert.equal(careRes.status, 200);
      assert.deepEqual(careRes.data.care_events, []);

      // 5. Simulate bridge restart and redeliver the same GRAIN_OUTPUT_EVENT: still stored ONCE.
      await bridge.close();
      bridge = new PetlibroBridge({
        brokerUrl: petlibroBrokerUrl,
        db,
        now: () => fixedNowMs,
      });
      await bridge.waitUntilReady();
      await pub("event", {
        cmd: "GRAIN_OUTPUT_EVENT",
        msgId: "feed_sched_001",
        execStep: "GRAIN_END",
        finished: true,
        actualGrainNum: 2,
        type: 1,
        planId: 101,
        ts: feedTs,
      });
      await new Promise((r) => setTimeout(r, 150));
      const afterRestartEvents = (
        await httpJson(baseUrl, "GET", `/v1/devices/${bridgedDeviceId}/events`, ownerToken)
      ).data.events as Array<Record<string, unknown>>;
      assert.equal(afterRestartEvents.filter((e) => e.type === "feeder.dispensed").length, 2);

      // 6. Reject feed command via owner HTTP API
      const ownerFeedRes = await httpJson(
        baseUrl,
        "POST",
        `/v1/devices/${bridgedDeviceId}/commands`,
        ownerToken,
        { type: "feeder.feed", params: { amount_g: 20 } },
      );
      assert.equal(ownerFeedRes.status, 403);
      assert.equal((ownerFeedRes.data.error as Record<string, unknown>).code, "not_allowed");

      // 7. Reject feed command via helper grant
      const helperGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "hlp_bridge_01",
        device_ids: [bridgedDeviceId],
        actions: ["read", "feed"],
        expires_at: formatUtcTimestamp(fixedNowMs + 3600_000),
      });
      assert.equal(helperGrant.status, 201);
      const helperFeedRes = await httpJson(
        baseUrl,
        "POST",
        `/v1/devices/${bridgedDeviceId}/commands`,
        helperGrant.data.token as string,
        { type: "feeder.feed", params: { amount_g: 20 } },
      );
      assert.equal(helperFeedRes.status, 403);
      assert.equal((helperFeedRes.data.error as Record<string, unknown>).code, "not_allowed");

      // 8. MCP shows bridged/not conformant and rejects feed_request
      const assistantGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "agt_bridge_01",
        principal_type: "assistant",
        device_ids: [bridgedDeviceId],
        actions: ["read", "feed_request"],
        expires_at: formatUtcTimestamp(fixedNowMs + 3600_000),
      });
      assert.equal(assistantGrant.status, 201);
      assistantClient = await connectMcpClient(baseUrl, assistantGrant.data.token as string);
      const mcpList = parseToolJson(await assistantClient.callTool({ name: "devices_list", arguments: {} }));
      const mcpDevices = mcpList.devices as Array<Record<string, unknown>>;
      assert.equal(mcpDevices.length, 1);
      assert.equal(mcpDevices[0]!.bridged, true);
      assert.equal(mcpDevices[0]!.read_only, true);
      assert.equal(mcpDevices[0]!.conformance, BRIDGED_CONFORMANCE_LABEL);

      const mcpFeedRes = (await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: bridgedDeviceId, amount_g: 20 },
      })) as { isError?: boolean };
      assert.equal(mcpFeedRes.isError, true);
      assert.equal(
        ((parseToolJson(mcpFeedRes).error as Record<string, unknown>).code),
        "not_allowed",
      );

      // 9. Defense in depth: pre-existing feed_requests row cannot be confirmed
      const seededReqId = "freq_bridge_test1";
      const code = "secretcode1234";
      db.createFeedRequest({
        request_id: seededReqId,
        device_id: bridgedDeviceId,
        amount_g: 20,
        reason: "defense-in-depth test",
        assistant_id: "agt_bridge_01",
        grant_id: assistantGrant.data.grant_id as string,
        confirm_code_hash: sha256Hex(code),
        created_at: formatUtcTimestamp(fixedNowMs),
        expires_at: formatUtcTimestamp(fixedNowMs + 300_000),
      });
      const confirmRes = await httpJson(
        baseUrl,
        "POST",
        `/v1/feed-requests/${seededReqId}/confirm`,
        ownerToken,
        {},
      );
      assert.equal(confirmRes.status, 403);
      assert.equal((confirmRes.data.error as Record<string, unknown>).code, "not_allowed");

      // 10. Defense in depth: GatewayMqtt.publishCommand refuses bridged device
      await assert.rejects(
        gwMqtt.publishCommand({
          aipap_version: "0.2",
          device_id: bridgedDeviceId,
          command_id: "cmd_direct_bridge1",
          type: "feeder.feed",
          actor: { type: "owner", id: "usr_owner_test" },
          issued_at: formatUtcTimestamp(fixedNowMs),
          expires_at: formatUtcTimestamp(fixedNowMs + 60_000),
          params: { amount_g: 20 },
        }),
        /read-only bridged device/,
      );

      // 11. Neither broker received any command; bridge never published anything.
      assert.deepEqual(bridgePublishes, []);
      assert.ok(!aipapPublishes.some((t) => t.endsWith("/command")));

      // 12. Unpairing a bridged device does not call Mosquitto dynsec revokeDevice.
      const delRes = await httpJson(baseUrl, "DELETE", `/v1/devices/${bridgedDeviceId}`, ownerToken);
      assert.equal(delRes.status, 200);
      assert.deepEqual(revokedDevices, []);
    } finally {
      await assistantClient?.close();
      await new Promise<void>((resolve) => feederPub.end(false, {}, () => resolve()));
      await bridge.close();
      server.close();
      await gwMqtt.close();
      db.close();
      await new Promise<void>((resolve) => petlibroAedes.close(() => resolve()));
      await new Promise<void>((resolve) => petlibroBrokerServer.close(() => resolve()));
      await new Promise<void>((resolve) => aipapAedes.close(() => resolve()));
      await new Promise<void>((resolve) => aipapBrokerServer.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("converts portions to calibrated amount_g only when operator gramsPerPortion is configured", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "aipap-petlibro-cal-"));
    const fixedNowMs = Date.parse("2026-12-22T12:00:00Z");
    const db = new GatewayDatabase(path.join(tempDir, "gateway.sqlite"));

    const petlibroAedes = createTestAedes();
    const petlibroBrokerServer = createTcpServer((socket) => petlibroAedes.handle(socket));
    await new Promise<void>((resolve) => petlibroBrokerServer.listen(0, "127.0.0.1", resolve));
    const petlibroPort = (petlibroBrokerServer.address() as AddressInfo).port;
    const petlibroBrokerUrl = `mqtt://127.0.0.1:${petlibroPort}`;

    // Synthetic test calibration factor (10 g/portion); NOT a Petlibro hardware specification.
    const bridge = new PetlibroBridge({
      brokerUrl: petlibroBrokerUrl,
      db,
      gramsPerPortion: 10,
      allowedSerials: ["AF06ALLOW0001"],
      now: () => fixedNowMs,
    });
    await bridge.waitUntilReady();

    const pubClient = mqtt.connect(petlibroBrokerUrl, { clientId: "test-pub", protocolVersion: 4 });
    await new Promise<void>((resolve, reject) => {
      pubClient.once("connect", () => resolve());
      pubClient.once("error", reject);
    });

    try {
      // Filtered-out serial is ignored
      await new Promise<void>((resolve, reject) => {
        pubClient.publish(
          "dl/PLAF301/AF06OTHER9999/device/event/post",
          JSON.stringify({
            cmd: "GRAIN_OUTPUT_EVENT",
            msgId: "ignored_001",
            execStep: "GRAIN_END",
            finished: true,
            actualGrainNum: 2,
            type: 2,
            ts: fixedNowMs,
          }),
          { qos: 1 },
          (err) => (err ? reject(err) : resolve()),
        );
      });
      // Allowed serial is recorded with calibrated grams
      await new Promise<void>((resolve, reject) => {
        pubClient.publish(
          "dl/PLAF301/AF06ALLOW0001/device/event/post",
          JSON.stringify({
            cmd: "GRAIN_OUTPUT_EVENT",
            msgId: "allow_001",
            execStep: "GRAIN_END",
            finished: true,
            actualGrainNum: 3,
            type: 2,
            ts: fixedNowMs,
          }),
          { qos: 1 },
          (err) => (err ? reject(err) : resolve()),
        );
      });

      const allowedId = derivePetlibroDeviceId("PLAF301", "AF06ALLOW0001");
      const ignoredId = derivePetlibroDeviceId("PLAF301", "AF06OTHER9999");

      const events = await waitFor(() => {
        const list = db.listEvents(allowedId);
        return list.length > 0 ? list : false;
      });
      assert.equal(db.getDevice(ignoredId), undefined);
      assert.equal(events.length, 1);
      const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
      const data = payload.data as Record<string, unknown>;
      assert.equal(data.source, "command");
      assert.equal(data.portions, 3);
      assert.equal(data.amount_g, 30);
      assert.equal(data.measurement, "calibrated");
      assert.equal(data.conformance, BRIDGED_CONFORMANCE_LABEL);
    } finally {
      await new Promise<void>((resolve) => pubClient.end(false, {}, () => resolve()));
      await bridge.close();
      db.close();
      await new Promise<void>((resolve) => petlibroAedes.close(() => resolve()));
      await new Promise<void>((resolve) => petlibroBrokerServer.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not block startup when Petlibro broker is unreachable and ingests events once it comes up", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "aipap-petlibro-late-"));
    const certs = generateTestCerts(tempDir);
    const fixedNowMs = Date.parse("2026-12-22T12:00:00Z");

    // Reserve an unused port for the Petlibro broker (initially down).
    const probeServer = createTcpServer();
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const petlibroPort = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    const petlibroBrokerUrl = `mqtt://127.0.0.1:${petlibroPort}`;

    // Start native AIPAP TLS broker + gateway HTTP server.
    const aipapAedes = createTestAedes();
    const aipapBrokerServer = createTlsServer(
      { cert: certs.serverCert, key: certs.serverKey, minVersion: "TLSv1.2" },
      (socket) => aipapAedes.handle(socket),
    );
    await new Promise<void>((resolve) => aipapBrokerServer.listen(0, "127.0.0.1", resolve));
    const aipapBrokerUrl = `mqtts://127.0.0.1:${(aipapBrokerServer.address() as AddressInfo).port}`;

    const schemas = loadDeviceSchemas(SCHEMAS_DIR);
    const signingKey = loadOrCreateSigningKey(path.join(tempDir, "ed25519.pem"), "gw_test#1");
    const db = new GatewayDatabase(path.join(tempDir, "gateway.sqlite"));
    const gwMqtt = new GatewayMqtt({
      brokerUrl: aipapBrokerUrl,
      username: "gateway",
      password: randomSecret(24),
      caCert: certs.caCert,
      db,
      schemas,
      signingKey,
      brokerAdmin: { async provisionDevice() {}, async revokeDevice() {} },
      useMosquittoDynsec: false,
      now: () => fixedNowMs,
    });
    await gwMqtt.waitUntilReady();

    let unreachableCalled = false;
    let connectedCalled = false;
    const bridge = startPetlibroBridge(
      {
        brokerUrl: petlibroBrokerUrl,
        db,
        connectTimeoutMs: 150,
        now: () => fixedNowMs,
      },
      {
        onUnreachable: () => {
          unreachableCalled = true;
        },
        onConnected: () => {
          connectedCalled = true;
        },
      },
    );

    const auth = new Authenticator(randomSecret(32), "usr_owner_test", db, () => fixedNowMs);
    const server = createGatewayServer({
      db,
      mqtt: gwMqtt,
      auth,
      schemas,
      signingKey,
      publicBrokerUrl: aipapBrokerUrl,
      caCertPem: certs.caCert.toString("utf8"),
      ownerId: "usr_owner_test",
      now: () => fixedNowMs,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    let petlibroAedes: TestAedes | null = null;
    let petlibroBrokerServer: ReturnType<typeof createTcpServer> | null = null;
    let pubClient: mqtt.MqttClient | null = null;

    try {
      // Gateway responds immediately even while Petlibro broker is down.
      const health = await httpJson(baseUrl, "GET", "/health");
      assert.equal(health.status, 200);
      assert.equal(health.data.status, "ok");

      // Wait for initial connect timeout callback (no unhandled rejection).
      await waitFor(() => unreachableCalled, 2000);
      assert.equal(connectedCalled, false);

      // Now bring the Petlibro broker up on the same port.
      petlibroAedes = createTestAedes();
      petlibroBrokerServer = createTcpServer((socket) => petlibroAedes!.handle(socket));
      await new Promise<void>((resolve) => petlibroBrokerServer!.listen(petlibroPort, "127.0.0.1", resolve));

      // Bridge reconnects and subscribes automatically on late first connect.
      await waitFor(() => connectedCalled, 6000);

      pubClient = mqtt.connect(petlibroBrokerUrl, { clientId: "late-feeder", protocolVersion: 4 });
      await new Promise<void>((resolve, reject) => {
        pubClient!.once("connect", () => resolve());
        pubClient!.once("error", reject);
      });
      await new Promise<void>((resolve, reject) => {
        pubClient!.publish(
          "dl/PLAF103/AF01LATE00001/device/event/post",
          JSON.stringify({
            cmd: "GRAIN_OUTPUT_EVENT",
            msgId: "late_feed_001",
            execStep: "GRAIN_END",
            finished: true,
            actualGrainNum: 1,
            type: 1,
            planId: 7,
            ts: fixedNowMs,
          }),
          { qos: 1 },
          (err) => (err ? reject(err) : resolve()),
        );
      });

      const deviceId = derivePetlibroDeviceId("PLAF103", "AF01LATE00001");
      const events = await waitFor(() => {
        const list = db.listEvents(deviceId);
        return list.length > 0 ? list : false;
      });
      assert.equal(events.length, 1);
      assert.equal(events[0]!.type, "feeder.dispensed");
    } finally {
      if (pubClient) await new Promise<void>((resolve) => pubClient!.end(false, {}, () => resolve()));
      await bridge.close();
      server.close();
      await gwMqtt.close();
      db.close();
      if (petlibroAedes) await new Promise<void>((resolve) => petlibroAedes!.close(() => resolve()));
      if (petlibroBrokerServer) await new Promise<void>((resolve) => petlibroBrokerServer!.close(() => resolve()));
      await new Promise<void>((resolve) => aipapAedes.close(() => resolve()));
      await new Promise<void>((resolve) => aipapBrokerServer.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("marks silent bridged devices offline after 5 min (and on restart) without touching native devices", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "aipap-petlibro-watchdog-"));
    const dbPath = path.join(tempDir, "gateway.sqlite");
    let nowMs = Date.parse("2026-12-22T12:00:00Z");

    const petlibroAedes = createTestAedes();
    const petlibroBrokerServer = createTcpServer((socket) => petlibroAedes.handle(socket));
    await new Promise<void>((resolve) => petlibroBrokerServer.listen(0, "127.0.0.1", resolve));
    const petlibroBrokerUrl = `mqtt://127.0.0.1:${(petlibroBrokerServer.address() as AddressInfo).port}`;

    let db = new GatewayDatabase(dbPath);
    // Native conformant device (bridge_source = null) must never be touched by the bridge watchdog.
    db.createDevice("dev_native_0001", "Native Feeder", formatUtcTimestamp(nowMs));
    db.updateAvailability("dev_native_0001", "online", formatUtcTimestamp(nowMs));

    let bridge = new PetlibroBridge({
      brokerUrl: petlibroBrokerUrl,
      db,
      offlineAfterMs: PETLIBRO_OFFLINE_AFTER_MS,
      watchdogIntervalMs: 30,
      now: () => nowMs,
    });
    await bridge.waitUntilReady();

    const pubClient = mqtt.connect(petlibroBrokerUrl, { clientId: "wd-feeder", protocolVersion: 4 });
    await new Promise<void>((resolve, reject) => {
      pubClient.once("connect", () => resolve());
      pubClient.once("error", reject);
    });
    const sendHeartbeat = () =>
      new Promise<void>((resolve, reject) => {
        pubClient.publish(
          "dl/PLAF103/AF01WATCH0001/device/heart/post",
          JSON.stringify({ cmd: "HEARTBEAT", count: 1, rssi: -50, wifiType: 1, ts: nowMs }),
          { qos: 1 },
          (err) => (err ? reject(err) : resolve()),
        );
      });

    const bridgedId = derivePetlibroDeviceId("PLAF103", "AF01WATCH0001");

    try {
      // Heartbeat marks bridged device online.
      await sendHeartbeat();
      await waitFor(() => db.getDevice(bridgedId)?.availability === "online");

      // Assigning pets while silent does not reset the watchdog timestamp (uses last_seen_at).
      nowMs += 4 * 60 * 1000;
      db.setDevicePets(bridgedId, ["pet_milo"], formatUtcTimestamp(nowMs));
      assert.equal(db.getDevice(bridgedId)?.availability, "online");

      // Reaching 5 minutes of silence flips bridged device offline; native device stays online.
      nowMs += 60 * 1000;
      await waitFor(() => db.getDevice(bridgedId)?.availability === "offline", 2000);
      assert.equal(db.getDevice("dev_native_0001")?.availability, "online");

      // Next heartbeat brings bridged device back online.
      await sendHeartbeat();
      await waitFor(() => db.getDevice(bridgedId)?.availability === "online");

      // Simulate restart while feeder stays silent beyond 5 minutes and DB still says online.
      await bridge.close();
      db.close();
      nowMs += PETLIBRO_OFFLINE_AFTER_MS + 1000;
      db = new GatewayDatabase(dbPath);
      assert.equal(db.getDevice(bridgedId)?.availability, "online");
      bridge = new PetlibroBridge({
        brokerUrl: petlibroBrokerUrl,
        db,
        offlineAfterMs: PETLIBRO_OFFLINE_AFTER_MS,
        watchdogIntervalMs: 30,
        now: () => nowMs,
      });
      await bridge.waitUntilReady();

      assert.equal(db.getDevice(bridgedId)?.availability, "offline");
      assert.equal(db.getDevice("dev_native_0001")?.availability, "online");
    } finally {
      await new Promise<void>((resolve) => pubClient.end(false, {}, () => resolve()));
      await bridge.close();
      db.close();
      await new Promise<void>((resolve) => petlibroAedes.close(() => resolve()));
      await new Promise<void>((resolve) => petlibroBrokerServer.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
