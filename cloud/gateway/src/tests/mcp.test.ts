import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Aedes from "aedes";
import {
  Feeder,
  FeederMqttClient,
  MemoryFeederStore,
  formatUtcTimestamp,
} from "../../../../simulator/dist/lib.js";
import { Authenticator } from "../auth.js";
import type { BrokerAdmin } from "../broker-admin.js";
import { loadOrCreateSigningKey, randomSecret } from "../crypto.js";
import { GatewayDatabase } from "../db.js";
import type { FeedRequestCreatedNotice } from "../mcp.js";
import { GatewayMqtt } from "../mqtt.js";
import { loadDeviceSchemas } from "../schemas.js";
import { createGatewayServer } from "../server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCHEMAS_DIR = path.join(REPO_ROOT, "schemas");

function generateTestCerts(dir: string) {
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
    "/CN=AIPAP MCP Test CA",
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

async function connectMcpClient(baseUrl: string, token: string): Promise<Client> {
  const client = new Client({ name: "aipap-test-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolJson(result: Record<string, unknown>): Record<string, unknown> {
  const items = result.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(items) && items.length >= 1 && items[0]!.type === "text");
  return JSON.parse(items[0]!.text) as Record<string, unknown>;
}

describe("MCP server and human-confirmed feed requests", () => {
  it("enforces read-only tokens, single-use confirmation (code and page), tool allowlist, grant isolation, and privacy", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aipap-mcp-"));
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
      if (username === gatewayUser && pw === gatewayPass) return cb(null, true);
      if (username && deviceCreds.get(username) === pw && client.id === username) return cb(null, true);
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
      { cert: certs.serverCert, key: certs.serverKey, minVersion: "TLSv1.2" },
      (socket) => aedes.handle(socket),
    );
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", () => resolve()));
    const mqttPort = (tlsServer.address() as AddressInfo).port;
    const brokerUrl = `mqtts://127.0.0.1:${mqttPort}`;

    const schemas = loadDeviceSchemas(SCHEMAS_DIR);
    const signingKey = loadOrCreateSigningKey(path.join(dir, "gw-ed25519.pem"), "gw_mcp#1");
    const db = new GatewayDatabase(path.join(dir, "gateway.sqlite"));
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

    let serverTimeMs = Date.parse("2026-12-22T09:00:00Z");
    const notices = new Map<string, FeedRequestCreatedNotice>();
    const auth = new Authenticator(ownerToken, "usr_owner_01", db, () => serverTimeMs);
    const httpServer = createGatewayServer({
      db,
      mqtt,
      auth,
      schemas,
      signingKey,
      publicBrokerUrl: brokerUrl,
      caCertPem: certs.caCert.toString("utf8"),
      ownerId: "usr_owner_01",
      publicUrl: "http://127.0.0.1:8080",
      onFeedRequestCreated: (notice) => {
        notices.set(notice.request_id, notice);
      },
      now: () => serverTimeMs,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    let sim1: FeederMqttClient | undefined;
    const clients: Client[] = [];

    try {
      // Pair two devices: dev1 (virtual feeder) and dev2 (foreign device for isolation check).
      const pair1 = await httpJson(baseUrl, "POST", "/v1/devices", ownerToken, { name: "Kitchen Feeder" });
      assert.equal(pair1.status, 201);
      const dev1Id = pair1.data.device_id as string;
      const dev1Pw = pair1.data.password as string;

      const pair2 = await httpJson(baseUrl, "POST", "/v1/devices", ownerToken, { name: "Other Feeder" });
      assert.equal(pair2.status, 201);
      const dev2Id = pair2.data.device_id as string;

      const feeder1 = new Feeder({
        deviceId: dev1Id,
        store: new MemoryFeederStore(),
        now: () => serverTimeMs,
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
      await sim1.waitForConnect();

      await waitFor(async () => {
        const res = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, ownerToken);
        return res.status === 200 && res.data.availability === "online" && res.data.state !== null;
      });

      // Set limits (40g portion, 120g daily).
      const lim = await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, ownerToken, {
        command_id: "cmd_mcp_limits01",
        type: "feeder.set_limits",
        params: { portion_max_g: 40, daily_max_g: 120 },
      });
      assert.equal(lim.status, 202);
      await waitFor(async () => {
        const st = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}/commands/cmd_mcp_limits01`, ownerToken);
        return (st.data.reply as { status?: string } | null)?.status === "done";
      });

      // 1. Unauthenticated /mcp -> 401; owner token on /mcp -> 403 (must use assistant grant).
      assert.equal((await fetch(`${baseUrl}/mcp`, { method: "POST" })).status, 401);
      assert.equal(
        (
          await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${ownerToken}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          })
        ).status,
        403,
      );

      // 2. Assistant grants cannot hold direct 'feed' permission.
      const badGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "agt_bad_0001",
        principal_type: "assistant",
        device_ids: [dev1Id],
        actions: ["read", "feed"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(badGrant.status, 400);

      // 3. Create read-only assistant grant and read+feed_request assistant grant scoped to dev1.
      const roGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "agt_reader_01",
        principal_type: "assistant",
        device_ids: [dev1Id],
        actions: ["read"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(roGrant.status, 201);
      const roToken = roGrant.data.token as string;

      const helperRoGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "usr_helper_ro",
        device_ids: [dev1Id],
        actions: ["read"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(helperRoGrant.status, 201);
      const helperRoToken = helperRoGrant.data.token as string;

      const assistantGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "agt_helper_01",
        principal_type: "assistant",
        device_ids: [dev1Id],
        actions: ["read", "feed_request"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(assistantGrant.status, 201);
      const assistantToken = assistantGrant.data.token as string;

      // 4. Wrong method on /mcp with assistant token returns 405; verify exact MCP tool list.
      assert.equal(
        (await fetch(`${baseUrl}/mcp`, { method: "GET", headers: { authorization: `Bearer ${assistantToken}` } })).status,
        405,
      );
      const assistantClient = await connectMcpClient(baseUrl, assistantToken);
      clients.push(assistantClient);
      const toolsRes = await assistantClient.listTools();
      assert.deepEqual(
        toolsRes.tools.map((t) => t.name).sort(),
        ["device_status", "devices_list", "events_list", "feed_request", "feed_request_status"],
      );

      // 5. Verify device isolation: dev2 is not visible or accessible.
      const listData = parseToolJson(await assistantClient.callTool({ name: "devices_list", arguments: {} }));
      assert.deepEqual(
        (listData.devices as Array<{ device_id: string }>).map((d) => d.device_id),
        [dev1Id],
      );
      const foreignStatus = await assistantClient.callTool({
        name: "device_status",
        arguments: { device_id: dev2Id },
      });
      assert.equal(foreignStatus.isError, true);
      const foreignReq = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev2Id, amount_g: 15 },
      });
      assert.equal(foreignReq.isError, true);

      // 6. Assistant token cannot call HTTP command, grant, device, or confirm endpoints.
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, assistantToken, {
            type: "feeder.feed",
            params: { amount_g: 10 },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/devices/${dev1Id}/commands`, assistantToken, {
            type: "feeder.set_limits",
            params: { portion_max_g: 200, daily_max_g: 200 },
          })
        ).status,
        403,
      );
      assert.equal((await httpJson(baseUrl, "GET", "/v1/grants", assistantToken)).status, 403);
      assert.equal((await httpJson(baseUrl, "GET", "/v1/feed-requests", assistantToken)).status, 403);

      // 7. Read-only assistant token cannot create a feed_request; helper token is rejected on /mcp (403).
      const roClient = await connectMcpClient(baseUrl, roToken);
      clients.push(roClient);
      const roList = parseToolJson(await roClient.callTool({ name: "devices_list", arguments: {} }));
      assert.equal((roList.devices as unknown[]).length, 1);
      const roFeed = await roClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 15 },
      });
      assert.equal(roFeed.isError, true);
      assert.equal(db.listFeedRequests().length, 0);

      assert.equal(
        (
          await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${helperRoToken}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          })
        ).status,
        403,
      );
      assert.equal(db.listFeedRequests().length, 0);

      // 8. Assistant feed_request creates a pending request and dispenses NO food without confirmation.
      const reqRes = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 20, reason: "Evening meal <script>alert(1)</script>" },
      });
      assert.equal(reqRes.isError ?? false, false);
      const reqPayload = parseToolJson(reqRes);
      assert.equal(reqPayload.status, "pending_confirmation");
      assert.equal("confirm_code" in reqPayload, false);
      assert.equal("code" in reqPayload, false);
      assert.match(String(reqPayload.confirm_url), /^http:\/\/127\.0\.0\.1:8080\/confirm\/freq_/);
      const requestId = reqPayload.request_id as string;
      const notice = notices.get(requestId);
      assert.ok(notice && notice.confirm_code.length >= 16);

      // Confirm no dispense event exists before human approval.
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(feeder1.getState().feeder.used_g, 0);

      // Assistant cannot confirm its own request even with the code.
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/feed-requests/${requestId}/confirm`, assistantToken, {
            code: notice.confirm_code,
          })
        ).status,
        403,
      );

      // Wrong one-time code is rejected and leaves request pending.
      assert.equal(
        (await httpJson(baseUrl, "POST", `/v1/feed-requests/${requestId}/confirm`, undefined, { code: "wrong-code" }))
          .status,
        403,
      );
      assert.equal(feeder1.getState().feeder.used_g, 0);

      // HTML confirmation page escapes untrusted note and sets strict CSP.
      const pageRes = await fetch(`${baseUrl}/confirm/${requestId}`);
      assert.equal(pageRes.status, 200);
      assert.match(pageRes.headers.get("content-security-policy") ?? "", /default-src 'none'/);
      const pageHtml = await pageRes.text();
      assert.equal(pageHtml.includes("<script>"), false);
      assert.equal(pageHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), true);

      // 8b. Assistant can inspect its own pending request, but not leak codes or read another assistant's request.
      const pendingStatus = parseToolJson(
        await assistantClient.callTool({ name: "feed_request_status", arguments: { request_id: requestId } }),
      );
      assert.equal(pendingStatus.status, "pending");
      assert.equal(pendingStatus.outcome, "pending_confirmation");
      assert.equal("confirm_code" in pendingStatus, false);
      assert.equal("confirmed_by" in pendingStatus, false);

      // 9. Confirm with the one-time code: waits for device reply, returns 200 with outcome=done and status URLs.
      const confirm1 = await httpJson(baseUrl, "POST", `/v1/feed-requests/${requestId}/confirm`, undefined, {
        code: notice.confirm_code,
      });
      assert.equal(confirm1.status, 200);
      assert.equal(confirm1.data.outcome, "done");
      assert.equal((confirm1.data.reply as { status: string; dispensed_g: number }).status, "done");
      assert.equal((confirm1.data.reply as { status: string; dispensed_g: number }).dispensed_g, 20);
      const cmdId1 = confirm1.data.command_id as string;
      assert.equal(
        confirm1.data.command_status_url,
        `http://127.0.0.1:8080/v1/devices/${dev1Id}/commands/${cmdId1}`,
      );
      assert.equal(confirm1.data.confirm_url, `http://127.0.0.1:8080/confirm/${requestId}`);
      const cmd1 = confirm1.data.command as Record<string, unknown>;
      assert.deepEqual(cmd1.actor, { type: "assistant", id: "agt_helper_01" });
      assert.deepEqual(cmd1.confirmed_by, { type: "owner", id: "usr_owner_01" });

      const doneStatus = parseToolJson(
        await assistantClient.callTool({ name: "feed_request_status", arguments: { request_id: requestId } }),
      );
      assert.equal(doneStatus.status, "confirmed");
      assert.equal(doneStatus.outcome, "done");
      assert.equal((doneStatus.reply as { dispensed_g: number }).dispensed_g, 20);

      // Refreshing /confirm/{id} without auth also shows the device's reply.
      const refreshedDoneHtml = await fetch(`${baseUrl}/confirm/${requestId}`).then((r) => r.text());
      assert.match(refreshedDoneHtml, /The device dispensed 20 g\./);

      await waitFor(async () => {
        const ev = await assistantClient.callTool({
          name: "events_list",
          arguments: { device_id: dev1Id, type: "feeder.dispensed", since: "2026-12-22T00:00:00Z" },
        });
        const parsed = parseToolJson(ev);
        return (parsed.events as Array<{ data: { command_id?: string; actor_type?: string } }>).some(
          (e) => e.data.command_id === cmdId1 && e.data.actor_type === "assistant",
        );
      });
      assert.equal(feeder1.getState().feeder.used_g, 20);

      // Single-use: second confirm with same code OR owner token returns 409 and dispenses nothing more.
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/feed-requests/${requestId}/confirm`, undefined, {
            code: notice.confirm_code,
          })
        ).status,
        409,
      );
      assert.equal(
        (await httpJson(baseUrl, "POST", `/v1/feed-requests/${requestId}/confirm`, ownerToken, {})).status,
        409,
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(feeder1.getState().feeder.used_g, 20);

      // 10. Confirm via HTML page form works and is single-use.
      const req2 = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 10 } }),
      );
      const req2Id = req2.request_id as string;
      const formRes = await fetch(`${baseUrl}/confirm/${req2Id}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: ownerToken, action: "confirm" }),
      });
      assert.equal(formRes.status, 200);
      assert.match(await formRes.text(), /The device dispensed 10 g\./);
      await waitFor(() => feeder1.getState().feeder.used_g === 30);

      // The page reports the device's answer, not only that the command was sent.
      const confirmForm = (id: string) =>
        fetch(`${baseUrl}/confirm/${id}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: ownerToken, action: "confirm" }),
        }).then((r) => r.text());
      // feed_request rejects portions above known device limits immediately without creating a request.
      const countBeforeOverLimit = db.listFeedRequests().length;
      const noticesBeforeOverLimit = notices.size;
      const overPortion = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 100 },
      });
      assert.equal(overPortion.isError, true);
      assert.equal((parseToolJson(overPortion).error as { code: string }).code, "portion_limit");
      assert.equal(db.listFeedRequests().length, countBeforeOverLimit);
      assert.equal(notices.size, noticesBeforeOverLimit);

      const belowStep = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 2 },
      });
      assert.equal(belowStep.isError, true);
      assert.equal((parseToolJson(belowStep).error as { code: string }).code, "below_step");
      assert.equal(db.listFeedRequests().length, countBeforeOverLimit);

      // Below device step_g (if step_g > 1) and daily_limit are also rejected immediately.
      const savedDev1State = db.getDevice(dev1Id)!.state_json!;
      const parsedDev1State = JSON.parse(savedDev1State) as { feeder: { used_g: number; limits: { portion_max_g: number; daily_max_g: number } | null } };
      db.updateState(
        dev1Id,
        JSON.stringify({ ...parsedDev1State, feeder: { ...parsedDev1State.feeder, used_g: 100 } }),
        formatUtcTimestamp(serverTimeMs),
      );
      const overDaily = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 30 },
      });
      assert.equal(overDaily.isError, true);
      assert.equal((parseToolJson(overDaily).error as { code: string }).code, "daily_limit");
      assert.equal(db.listFeedRequests().length, countBeforeOverLimit);

      // limits_unset is rejected immediately when the device reports limits: null.
      db.updateState(
        dev1Id,
        JSON.stringify({ ...parsedDev1State, feeder: { ...parsedDev1State.feeder, limits: null } }),
        formatUtcTimestamp(serverTimeMs),
      );
      const unsetLimits = await assistantClient.callTool({
        name: "feed_request",
        arguments: { device_id: dev1Id, amount_g: 10 },
      });
      assert.equal(unsetLimits.isError, true);
      assert.equal((parseToolJson(unsetLimits).error as { code: string }).code, "limits_unset");
      assert.equal(db.listFeedRequests().length, countBeforeOverLimit);
      db.updateState(dev1Id, savedDev1State, formatUtcTimestamp(serverTimeMs));

      // The page and feed_request_status still report a device refusal if limits were lowered after creation.
      const seedOverLimitId = "freq_overlim_0001";
      db.createFeedRequest({
        request_id: seedOverLimitId,
        device_id: dev1Id,
        amount_g: 100,
        reason: null,
        assistant_id: "agt_helper_01",
        grant_id: assistantGrant.data.grant_id as string,
        confirm_code_hash: "unused",
        created_at: formatUtcTimestamp(serverTimeMs),
        expires_at: formatUtcTimestamp(serverTimeMs + 300_000),
      });
      assert.match(await confirmForm(seedOverLimitId), /refused the command \(portion_limit\)/);
      const rejectedStatus = parseToolJson(
        await assistantClient.callTool({ name: "feed_request_status", arguments: { request_id: seedOverLimitId } }),
      );
      assert.equal(rejectedStatus.outcome, "rejected");
      assert.equal((rejectedStatus.reply as { reason: string }).reason, "portion_limit");
      assert.equal(feeder1.getState().feeder.used_g, 30);

      // dev2 has no device connected: the test stands in for its reply, then leaves one command unanswered.
      const requestForDev2 = (requestId: string, grantId: string | null = null) => {
        db.createFeedRequest({
          request_id: requestId,
          device_id: dev2Id,
          amount_g: 10,
          reason: null,
          assistant_id: "agt_helper_01",
          grant_id: grantId,
          confirm_code_hash: "unused",
          created_at: formatUtcTimestamp(serverTimeMs),
          expires_at: formatUtcTimestamp(serverTimeMs + 300_000),
        });
        return confirmForm(requestId);
      };
      const failedPage = requestForDev2("freq_failed_0001");
      const failedCmdId = await waitFor(() => db.getFeedRequest("freq_failed_0001")?.command_id ?? undefined);
      db.saveCommandReply(
        dev2Id,
        failedCmdId,
        JSON.stringify({ status: "failed", reason: "jam" }),
        formatUtcTimestamp(serverTimeMs),
      );
      assert.match(await failedPage, /did not finish \(jam\)/);
      const ownerFailedView = await httpJson(baseUrl, "GET", "/v1/feed-requests/freq_failed_0001", ownerToken);
      assert.equal(ownerFailedView.status, 200);
      assert.equal(ownerFailedView.data.outcome, "failed");
      assert.equal((ownerFailedView.data.reply as { reason: string }).reason, "jam");
      assert.match(await requestForDev2("freq_silent_0001"), /has not replied yet\. The outcome is unknown/);

      // Assistant scoped to dev2 sees failed (jam) and sent/unknown outcomes via feed_request_status.
      const dev2Grant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "agt_dev2_0001",
        principal_type: "assistant",
        device_ids: [dev2Id],
        actions: ["read", "feed_request"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(dev2Grant.status, 201);
      const dev2Client = await connectMcpClient(baseUrl, dev2Grant.data.token as string);
      clients.push(dev2Client);

      const dev2FailReq = parseToolJson(
        await dev2Client.callTool({ name: "feed_request", arguments: { device_id: dev2Id, amount_g: 10 } }),
      );
      const dev2FailId = dev2FailReq.request_id as string;
      const dev2FailConfirm = httpJson(baseUrl, "POST", `/v1/feed-requests/${dev2FailId}/confirm`, ownerToken, {});
      const dev2FailCmdId = await waitFor(() => db.getFeedRequest(dev2FailId)?.command_id ?? undefined);
      db.saveCommandReply(
        dev2Id,
        dev2FailCmdId,
        JSON.stringify({ status: "failed", reason: "jam" }),
        formatUtcTimestamp(serverTimeMs),
      );
      const dev2FailApiRes = await dev2FailConfirm;
      assert.equal(dev2FailApiRes.status, 200);
      assert.equal(dev2FailApiRes.data.outcome, "failed");
      assert.equal((dev2FailApiRes.data.reply as { reason: string }).reason, "jam");
      const dev2FailStatus = parseToolJson(
        await dev2Client.callTool({ name: "feed_request_status", arguments: { request_id: dev2FailId } }),
      );
      assert.equal(dev2FailStatus.outcome, "failed");
      assert.equal((dev2FailStatus.reply as { reason: string }).reason, "jam");

      // Verify dev1 assistant cannot read dev2 request (isolated as not_found).
      const dev2StatusForDev1Assistant = await assistantClient.callTool({
        name: "feed_request_status",
        arguments: { request_id: dev2FailId },
      });
      assert.equal(dev2StatusForDev1Assistant.isError, true);
      assert.equal((parseToolJson(dev2StatusForDev1Assistant).error as { code: string }).code, "not_found");

      // Verify sent -> unknown transition when command expires without a device reply.
      const dev2SilentReq = parseToolJson(
        await dev2Client.callTool({ name: "feed_request", arguments: { device_id: dev2Id, amount_g: 10 } }),
      );
      const dev2SilentId = dev2SilentReq.request_id as string;
      const dev2SilentConfirm = await httpJson(
        baseUrl,
        "POST",
        `/v1/feed-requests/${dev2SilentId}/confirm`,
        ownerToken,
        {},
      );
      assert.equal(dev2SilentConfirm.status, 202);
      assert.equal(dev2SilentConfirm.data.outcome, "sent");
      assert.equal(dev2SilentConfirm.data.reply, null);
      assert.equal(
        dev2SilentConfirm.data.command_status_url,
        `http://127.0.0.1:8080/v1/devices/${dev2Id}/commands/${dev2SilentConfirm.data.command_id}`,
      );
      assert.equal(dev2SilentConfirm.data.confirm_url, `http://127.0.0.1:8080/confirm/${dev2SilentId}`);
      const dev2SentStatus = parseToolJson(
        await dev2Client.callTool({ name: "feed_request_status", arguments: { request_id: dev2SilentId } }),
      );
      assert.equal(dev2SentStatus.outcome, "sent");
      serverTimeMs += 61_000;
      const dev2UnknownStatus = parseToolJson(
        await dev2Client.callTool({ name: "feed_request_status", arguments: { request_id: dev2SilentId } }),
      );
      assert.equal(dev2UnknownStatus.outcome, "unknown");
      serverTimeMs -= 61_000;

      // Another assistant grant cannot inspect this assistant's request (isolated as not_found).
      const foreignReqCheck = await roClient.callTool({
        name: "feed_request_status",
        arguments: { request_id: seedOverLimitId },
      });
      assert.equal(foreignReqCheck.isError, true);
      assert.equal((parseToolJson(foreignReqCheck).error as { code: string }).code, "not_found");

      // Human browser session: single-use login link, inbox, one-click confirm without token/code, CSRF, logout.
      assert.equal((await httpJson(baseUrl, "POST", "/v1/confirm-sessions", assistantToken, {})).status, 403);
      assert.equal((await httpJson(baseUrl, "POST", "/v1/confirm-sessions", helperRoToken, {})).status, 403);
      assert.equal(
        (
          await fetch(`${baseUrl}/confirm/login`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: assistantToken }),
            redirect: "manual",
          })
        ).status,
        403,
      );

      const sessionTicketRes = await httpJson(baseUrl, "POST", "/v1/confirm-sessions", ownerToken, {});
      assert.equal(sessionTicketRes.status, 201);
      const loginUrlPath = new URL(sessionTicketRes.data.login_url as string).pathname;
      const signInRes = await fetch(`${baseUrl}${loginUrlPath}`, { redirect: "manual" });
      assert.equal(signInRes.status, 303);
      assert.equal(signInRes.headers.get("location"), "/confirm");
      const setCookie = signInRes.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      assert.match(setCookie, /Path=\/confirm/);
      const ownerCookie = setCookie.split(";")[0]!;

      // Sign-in ticket is single-use.
      assert.equal((await fetch(`${baseUrl}${loginUrlPath}`, { redirect: "manual" })).status, 403);

      // Signed-in inbox lists pending requests; confirmation page has no token/code inputs.
      const sessionReq = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 5 } }),
      );
      const sessionReqId = sessionReq.request_id as string;
      const inboxHtml = await fetch(`${baseUrl}/confirm`, { headers: { cookie: ownerCookie } }).then((r) => r.text());
      assert.equal(inboxHtml.includes(sessionReqId), true);
      const signedInPageHtml = await fetch(`${baseUrl}/confirm/${sessionReqId}`, {
        headers: { cookie: ownerCookie },
      }).then((r) => r.text());
      assert.equal(signedInPageHtml.includes('name="token"'), false);
      assert.equal(signedInPageHtml.includes('name="code"'), false);
      const csrfMatch = /name="csrf_token" value="([a-f0-9]+)"/.exec(signedInPageHtml);
      assert.ok(csrfMatch, "signed-in confirm page should include csrf_token");

      // Missing CSRF token is rejected (403); valid CSRF token confirms without token/code.
      const badCsrfRes = await fetch(`${baseUrl}/confirm/${sessionReqId}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: ownerCookie },
        body: new URLSearchParams({ action: "confirm", csrf_token: "wrong" }),
      });
      assert.equal(badCsrfRes.status, 403);
      const goodSessionConfirm = await fetch(`${baseUrl}/confirm/${sessionReqId}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: ownerCookie },
        body: new URLSearchParams({ action: "confirm", csrf_token: csrfMatch[1]! }),
      });
      assert.equal(goodSessionConfirm.status, 200);
      assert.match(await goodSessionConfirm.text(), /The device dispensed 5 g\./);
      await waitFor(() => feeder1.getState().feeder.used_g === 35);

      // One-time code form submission NEVER issues a browser session cookie.
      const codeOnlyReq = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 5 } }),
      );
      const codeOnlyReqId = codeOnlyReq.request_id as string;
      const codeOnlyRes = await fetch(`${baseUrl}/confirm/${codeOnlyReqId}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: notices.get(codeOnlyReqId)!.confirm_code, remember: "1", action: "deny" }),
      });
      assert.equal(codeOnlyRes.status, 200);
      assert.equal(codeOnlyRes.headers.get("set-cookie"), null);

      // remember=1 with owner token on /confirm/{id} issues a session cookie.
      const rememberReq = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 5 } }),
      );
      const rememberRes = await fetch(`${baseUrl}/confirm/${rememberReq.request_id}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: ownerToken, remember: "1", action: "deny" }),
      });
      assert.equal(rememberRes.status, 200);
      assert.match(rememberRes.headers.get("set-cookie") ?? "", /aipap_confirm_session=/);

      // Logout revokes the browser session immediately.
      const logoutRes = await fetch(`${baseUrl}/confirm/logout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: ownerCookie },
        body: new URLSearchParams({ csrf_token: csrfMatch[1]! }),
        redirect: "manual",
      });
      assert.equal(logoutRes.status, 303);
      const loggedOutPage = await fetch(`${baseUrl}/confirm/${sessionReqId}`, {
        headers: { cookie: ownerCookie },
      }).then((r) => r.text());
      assert.equal(loggedOutPage.includes("Sign out"), false);

      // Helper browser session is immediately invalidated when its grant is revoked.
      const helperFeedGrant = await httpJson(baseUrl, "POST", "/v1/grants", ownerToken, {
        helper_id: "usr_helper_feed1",
        device_ids: [dev1Id],
        actions: ["read", "feed"],
        expires_at: formatUtcTimestamp(serverTimeMs + 3600_000),
      });
      assert.equal(helperFeedGrant.status, 201);
      const helperTicketRes = await httpJson(
        baseUrl,
        "POST",
        "/v1/confirm-sessions",
        helperFeedGrant.data.token as string,
        {},
      );
      assert.equal(helperTicketRes.status, 201);
      const helperSignIn = await fetch(
        `${baseUrl}${new URL(helperTicketRes.data.login_url as string).pathname}`,
        { redirect: "manual" },
      );
      assert.equal(helperSignIn.status, 303);
      const helperCookie = (helperSignIn.headers.get("set-cookie") ?? "").split(";")[0]!;
      assert.equal((await httpJson(baseUrl, "DELETE", `/v1/grants/${helperFeedGrant.data.grant_id}`, ownerToken)).status, 200);
      const revokedInbox = await fetch(`${baseUrl}/confirm`, { headers: { cookie: helperCookie } }).then((r) => r.text());
      assert.equal(revokedInbox.includes("Sign in to confirm feed requests"), true);

      const formReplay = await fetch(`${baseUrl}/confirm/${req2Id}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: ownerToken, action: "confirm" }),
      });
      assert.equal(formReplay.status, 409);

      assert.equal(feeder1.getState().feeder.used_g, 35);

      // 11. Deny stops dispensing permanently and is visible via feed_request_status.
      const req3 = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 10 } }),
      );
      const req3Id = req3.request_id as string;
      const req3Notice = notices.get(req3Id)!;
      assert.equal(
        (await httpJson(baseUrl, "POST", `/v1/feed-requests/${req3Id}/deny`, ownerToken, {})).status,
        200,
      );
      const deniedStatus = parseToolJson(
        await assistantClient.callTool({ name: "feed_request_status", arguments: { request_id: req3Id } }),
      );
      assert.equal(deniedStatus.status, "denied");
      assert.equal(deniedStatus.outcome, "denied");
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/feed-requests/${req3Id}/confirm`, undefined, {
            code: req3Notice.confirm_code,
          })
        ).status,
        409,
      );
      assert.equal(feeder1.getState().feeder.used_g, 35);

      // 12. Expired request cannot be confirmed and reports effective status 'expired'.
      const req4 = parseToolJson(
        await assistantClient.callTool({
          name: "feed_request",
          arguments: { device_id: dev1Id, amount_g: 10, expires_in_s: 30 },
        }),
      );
      const req4Id = req4.request_id as string;
      serverTimeMs += 31_000;
      const req4Get = await httpJson(baseUrl, "GET", `/v1/feed-requests/${req4Id}`, ownerToken);
      assert.equal(req4Get.status, 200);
      assert.equal(req4Get.data.status, "expired");
      const pendingList = await httpJson(baseUrl, "GET", "/v1/feed-requests?status=pending", ownerToken);
      assert.equal(
        (pendingList.data.feed_requests as Array<{ request_id: string }>).some((r) => r.request_id === req4Id),
        false,
      );
      const expiredList = await httpJson(baseUrl, "GET", "/v1/feed-requests?status=expired", ownerToken);
      assert.equal(
        (expiredList.data.feed_requests as Array<{ request_id: string }>).some((r) => r.request_id === req4Id),
        true,
      );
      assert.equal(
        (await httpJson(baseUrl, "POST", `/v1/feed-requests/${req4Id}/confirm`, ownerToken, {})).status,
        410,
      );
      const expiredStatus = parseToolJson(
        await assistantClient.callTool({ name: "feed_request_status", arguments: { request_id: req4Id } }),
      );
      assert.equal(expiredStatus.status, "expired");
      assert.equal(expiredStatus.outcome, "expired");
      assert.equal(feeder1.getState().feeder.used_g, 35);

      // 13. Privacy: tracker.position, tracker.zone, and exact pet weight_g are stripped from BOTH /mcp
      //     and HTTP endpoints for assistant grants, while owner HTTP retains them and feeder portions stay.
      const tsNow = formatUtcTimestamp(serverTimeMs);
      db.updateState(
        dev1Id,
        JSON.stringify({
          aipap_version: "0.2",
          device_id: dev1Id,
          at: tsNow,
          clock: "ok",
          events_pending: 0,
          events_dropped: 0,
          scale: { weight_g: 4320 },
          tracker: { battery_pct: 90, position: { lat: 1.23, lon: 4.56 } },
        }),
        tsNow,
      );
      db.insertEvent(
        dev1Id,
        995,
        tsNow,
        "tracker.zone",
        JSON.stringify({
          aipap_version: "0.2",
          device_id: dev1Id,
          seq: 995,
          occurred_at: tsNow,
          type: "tracker.zone",
          data: { zone_id: "home", transition: "enter" },
        }),
        tsNow,
      );
      db.insertEvent(
        dev1Id,
        996,
        tsNow,
        "scale.reading",
        JSON.stringify({
          aipap_version: "0.2",
          device_id: dev1Id,
          seq: 996,
          occurred_at: tsNow,
          type: "scale.reading",
          data: { weight_g: 4320 },
        }),
        tsNow,
      );
      db.insertEvent(
        dev1Id,
        997,
        tsNow,
        "litter_box.visit",
        JSON.stringify({
          aipap_version: "0.2",
          device_id: dev1Id,
          seq: 997,
          occurred_at: tsNow,
          type: "litter_box.visit",
          data: { duration_s: 45, weight_g: 4310 },
        }),
        tsNow,
      );
      // Meal with unset clock (occurred_at: null) must still appear under `since` via received_at fallback.
      db.insertEvent(
        dev1Id,
        998,
        null,
        "feeder.dispensed",
        JSON.stringify({
          aipap_version: "0.2",
          device_id: dev1Id,
          seq: 998,
          occurred_at: null,
          type: "feeder.dispensed",
          data: { source: "schedule", amount_g: 15, measurement: "calibrated", entry_id: "morning" },
        }),
        tsNow,
      );

      // MCP checks using assistant grant.
      const mcpStatus = parseToolJson(
        await assistantClient.callTool({ name: "device_status", arguments: { device_id: dev1Id } }),
      );
      const mcpState = mcpStatus.state as {
        tracker: { position: unknown };
        scale: { weight_g: unknown };
      };
      assert.equal(mcpState.tracker.position, null);
      assert.equal(mcpState.scale.weight_g, null);

      const mcpEvents = parseToolJson(
        await assistantClient.callTool({
          name: "events_list",
          arguments: { device_id: dev1Id, since_seq: 994, since: "2026-12-22T00:00:00Z", limit: 2 },
        }),
      );
      assert.equal(mcpEvents.has_more, true);
      assert.equal(mcpEvents.next_since_seq, 997);
      const page1 = mcpEvents.events as Array<{
        seq: number;
        type: string;
        data: Record<string, unknown>;
        received_at: string;
      }>;
      assert.deepEqual(
        page1.map((e) => e.type),
        ["scale.reading", "litter_box.visit"],
      );
      assert.equal("weight_g" in page1[0]!.data, false);
      assert.equal("weight_g" in page1[1]!.data, false);
      assert.equal(page1[1]!.data.duration_s, 45);
      assert.equal(page1[0]!.received_at, tsNow);

      const mcpEventsPage2 = parseToolJson(
        await assistantClient.callTool({
          name: "events_list",
          arguments: {
            device_id: dev1Id,
            since_seq: mcpEvents.next_since_seq as number,
            since: "2026-12-22T00:00:00Z",
            limit: 2,
          },
        }),
      );
      assert.equal(mcpEventsPage2.has_more, false);
      assert.equal(mcpEventsPage2.next_since_seq, null);
      const page2 = mcpEventsPage2.events as Array<{
        seq: number;
        type: string;
        occurred_at: string | null;
        data: Record<string, unknown>;
        received_at: string;
      }>;
      assert.equal(page2.length, 1);
      assert.equal(page2[0]!.seq, 998);
      assert.equal(page2[0]!.occurred_at, null);
      assert.equal(page2[0]!.received_at, tsNow);
      assert.equal(page2[0]!.data.amount_g, 15);

      // HTTP checks for assistant grant vs owner.
      const httpAssistantDev = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, assistantToken);
      assert.equal((httpAssistantDev.data.state as { scale: { weight_g: unknown } }).scale.weight_g, null);
      assert.equal((httpAssistantDev.data.state as { tracker: { position: unknown } }).tracker.position, null);
      const httpAssistantEvents = await httpJson(
        baseUrl,
        "GET",
        `/v1/devices/${dev1Id}/events?since_seq=994`,
        assistantToken,
      );
      const haEvents = httpAssistantEvents.data.events as Array<{ type: string; data: Record<string, unknown> }>;
      assert.equal(haEvents.some((e) => e.type === "tracker.zone"), false);
      assert.equal("weight_g" in haEvents.find((e) => e.type === "scale.reading")!.data, false);
      assert.equal("weight_g" in haEvents.find((e) => e.type === "litter_box.visit")!.data, false);
      assert.equal(haEvents.find((e) => e.type === "feeder.dispensed")!.data.amount_g, 15);

      const httpOwnerDev = await httpJson(baseUrl, "GET", `/v1/devices/${dev1Id}`, ownerToken);
      assert.equal((httpOwnerDev.data.state as { scale: { weight_g: unknown } }).scale.weight_g, 4320);
      const httpOwnerEvents = await httpJson(
        baseUrl,
        "GET",
        `/v1/devices/${dev1Id}/events?since_seq=994`,
        ownerToken,
      );
      const hoEvents = httpOwnerEvents.data.events as Array<{ type: string; data: Record<string, unknown> }>;
      assert.equal(hoEvents.find((e) => e.type === "scale.reading")!.data.weight_g, 4320);
      assert.equal(hoEvents.find((e) => e.type === "litter_box.visit")!.data.weight_g, 4310);

      // 14. Revoking the assistant's grant blocks confirmation of its pending request.
      const req5 = parseToolJson(
        await assistantClient.callTool({ name: "feed_request", arguments: { device_id: dev1Id, amount_g: 10 } }),
      );
      const req5Id = req5.request_id as string;
      const req5Notice = notices.get(req5Id)!;
      assert.equal(
        (await httpJson(baseUrl, "DELETE", `/v1/grants/${assistantGrant.data.grant_id}`, ownerToken)).status,
        200,
      );
      assert.equal(
        (
          await httpJson(baseUrl, "POST", `/v1/feed-requests/${req5Id}/confirm`, undefined, {
            code: req5Notice.confirm_code,
          })
        ).status,
        410,
      );
      assert.equal(feeder1.getState().feeder.used_g, 35);
    } finally {
      for (const c of clients) {
        await c.close().catch(() => {});
      }
      await sim1?.close(false);
      await mqtt.close();
      httpServer.close();
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
      await new Promise<void>((resolve) => aedes.close(() => resolve()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
