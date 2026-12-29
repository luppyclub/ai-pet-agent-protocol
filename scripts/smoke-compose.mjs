import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const BASE = "http://127.0.0.1:8080";
const COMPOSE = ["compose", "-f", "cloud/compose.yaml", "-f", "cloud/compose.localhost.yaml", "--profile", "simulator"];

function readOwnerToken() {
  return execFileSync("docker", [...COMPOSE, "exec", "-T", "gateway", "cat", "/secrets/owner-token"], {
    encoding: "utf8",
  }).trim();
}

async function api(method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

async function waitFor(fn, label, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const token = readOwnerToken();
assert.ok(token.length >= 24, "generated owner token should be >= 24 chars");

// 1. Wait for auto-paired virtual feeder to come online with description and state.
const deviceId = await waitFor(async () => {
  const res = await api("GET", "/v1/devices", token);
  if (res.status !== 200) return false;
  const online = (res.data.devices || []).find(
    (d) => d.availability === "online" && d.description !== null && d.state !== null,
  );
  return online ? online.device_id : false;
}, "virtual feeder online");

// 2. Set limits.
const lim = await api("POST", `/v1/devices/${deviceId}/commands`, token, {
  command_id: "cmd_smoke_limits01",
  type: "feeder.set_limits",
  params: { portion_max_g: 40, daily_max_g: 120 },
});
assert.equal(lim.status, 202);
await waitFor(async () => {
  const st = await api("GET", `/v1/devices/${deviceId}/commands/cmd_smoke_limits01`, token);
  return st.data.reply?.status === "done";
}, "set_limits done");

// 3. Feed 20 g.
const feed = await api("POST", `/v1/devices/${deviceId}/commands`, token, {
  command_id: "cmd_smoke_feed0001",
  type: "feeder.feed",
  params: { amount_g: 20 },
});
assert.equal(feed.status, 202);
const feedReply = await waitFor(async () => {
  const st = await api("GET", `/v1/devices/${deviceId}/commands/cmd_smoke_feed0001`, token);
  return st.data.reply?.status === "done" ? st.data.reply : false;
}, "feed done");
assert.equal(feedReply.dispensed_g, 20);

// 4. Reject over-portion command on the device.
const over = await api("POST", `/v1/devices/${deviceId}/commands`, token, {
  command_id: "cmd_smoke_over0001",
  type: "feeder.feed",
  params: { amount_g: 50 },
});
assert.equal(over.status, 202);
const overReply = await waitFor(async () => {
  const st = await api("GET", `/v1/devices/${deviceId}/commands/cmd_smoke_over0001`, token);
  return st.data.reply ? st.data.reply : false;
}, "over-portion rejected");
assert.equal(overReply.status, "rejected");
assert.equal(overReply.reason, "portion_limit");

// 5. Verify dispensed event was stored durably.
await waitFor(async () => {
  const ev = await api("GET", `/v1/devices/${deviceId}/events`, token);
  return (ev.data.events || []).some((e) => e.type === "feeder.dispensed" && e.data.amount_g === 20);
}, "feeder.dispensed event stored");

// 6. Grant & immediately revoke temporary helper access.
const grant = await api("POST", "/v1/grants", token, {
  helper_id: "usr_smoke_helper",
  device_ids: [deviceId],
  actions: ["read", "feed"],
  expires_at: new Date(Date.now() + 3600_000).toISOString().slice(0, 19) + "Z",
});
assert.equal(grant.status, 201);
const helperToken = grant.data.token;
assert.equal((await api("GET", `/v1/devices/${deviceId}`, helperToken)).status, 200);
assert.equal((await api("DELETE", `/v1/grants/${grant.data.grant_id}`, token)).status, 200);
assert.equal((await api("GET", `/v1/devices/${deviceId}`, helperToken)).status, 401);

// 7. Assistant MCP flow: read events, create feed_request, confirm once with one-time code from gateway logs.
const assistantGrant = await api("POST", "/v1/grants", token, {
  helper_id: "agt_smoke_0001",
  principal_type: "assistant",
  device_ids: [deviceId],
  actions: ["read", "feed_request"],
  expires_at: new Date(Date.now() + 3600_000).toISOString().slice(0, 19) + "Z",
});
assert.equal(assistantGrant.status, 201);
const assistantToken = assistantGrant.data.token;

async function mcpCall(bearer, id, method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, data: await res.json() };
}

const toolsRes = await mcpCall(assistantToken, 1, "tools/list", {});
assert.equal(toolsRes.status, 200);
assert.deepEqual(
  toolsRes.data.result.tools.map((t) => t.name).sort(),
  ["device_status", "devices_list", "events_list", "feed_request", "feed_request_status"],
);

const reqRes = await mcpCall(assistantToken, 2, "tools/call", {
  name: "feed_request",
  arguments: { device_id: deviceId, amount_g: 10 },
});
assert.equal(reqRes.status, 200);
const reqPayload = JSON.parse(reqRes.data.result.content[0].text);
assert.equal(reqPayload.status, "pending_confirmation");
assert.equal("confirm_code" in reqPayload, false);
assert.ok(
  typeof reqPayload.confirm_url === "string" && reqPayload.confirm_url.startsWith(`${BASE}/confirm/`),
  `confirm_url should be an absolute URL starting with ${BASE}/confirm/, got: ${reqPayload.confirm_url}`,
);
const confirmPageRes = await fetch(reqPayload.confirm_url);
assert.equal(confirmPageRes.status, 200, "confirm_url should open with HTTP 200");

const logs = execFileSync("docker", [...COMPOSE, "logs", "--no-color", "gateway"], { encoding: "utf8" });
const codeMatch = new RegExp(`id=${reqPayload.request_id}(?=\\s).*?code=([A-Za-z0-9_-]+)`).exec(logs);
assert.ok(codeMatch, "gateway logs should contain one-time code for pending feed_request");
const confirm1 = await api("POST", `/v1/feed-requests/${reqPayload.request_id}/confirm`, undefined, {
  code: codeMatch[1],
});
assert.equal(confirm1.status, 200);
assert.equal(confirm1.data.outcome, "done");
assert.equal(confirm1.data.reply?.dispensed_g, 10);
assert.ok(typeof confirm1.data.command_status_url === "string");
assert.ok(typeof confirm1.data.confirm_url === "string");
const confirm2 = await api("POST", `/v1/feed-requests/${reqPayload.request_id}/confirm`, undefined, {
  code: codeMatch[1],
});
assert.equal(confirm2.status, 409);

// 8. Verify default compose file exposes zero ports.
const defaultCfg = execFileSync("docker", ["compose", "-f", "cloud/compose.yaml", "config", "--format", "json"], {
  encoding: "utf8",
});
const parsed = JSON.parse(defaultCfg);
for (const [name, svc] of Object.entries(parsed.services || {})) {
  assert.equal((svc.ports || []).length, 0, `Service ${name} must not expose ports by default`);
}

console.log(`Compose smoke test passed (device_id=${deviceId}).`);
