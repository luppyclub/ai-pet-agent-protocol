import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Authenticator, canAccessDevice, hasAction, type Principal } from "./auth.js";
import { canonicalizeJson, randomId, randomSecret, sha256Hex, type SigningKeyPair } from "./crypto.js";
import type { DeviceRow, GatewayDatabase, GrantRow } from "./db.js";
import { BrokerUnavailableError, formatUtcTimestamp, type GatewayMqtt } from "./mqtt.js";
import type { DeviceSchemaValidators } from "./schemas.js";

const MAX_HTTP_BODY_BYTES = 16_384;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const DEFAULT_COMMAND_TTL_S = 60;
const MAX_COMMAND_TTL_S = 600;

function parseStrictUtcTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  if (!UTC_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  // Reject overflowed calendar dates such as 2026-02-30T00:00:00Z.
  if (formatUtcTimestamp(ms) !== value) return null;
  return ms;
}

export interface GatewayServerOptions {
  db: GatewayDatabase;
  mqtt: GatewayMqtt;
  auth: Authenticator;
  schemas: DeviceSchemaValidators;
  signingKey: SigningKeyPair;
  publicBrokerUrl: string;
  caCertPem: string;
  now?: () => number;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_HTTP_BODY_BYTES) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  if (size === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON");
  }
  return parsed as Record<string, unknown>;
}

/**
 * §9: Strip tracker.position for helpers (sensitive location data).
 */
function sanitizeStateForPrincipal(state: unknown, principal: Principal): unknown {
  if (principal.role === "owner" || !state || typeof state !== "object") return state;
  const copy = structuredClone(state) as Record<string, unknown>;
  if (copy.tracker && typeof copy.tracker === "object") {
    (copy.tracker as Record<string, unknown>).position = null;
  }
  return copy;
}

function formatDevice(row: DeviceRow, principal: Principal) {
  const description = row.description_json ? JSON.parse(row.description_json) : null;
  const rawState = row.state_json ? JSON.parse(row.state_json) : null;
  const result: Record<string, unknown> = {
    device_id: row.device_id,
    name: row.name,
    availability: row.availability,
    description,
    state: sanitizeStateForPrincipal(rawState, principal),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (principal.role === "owner") {
    result.pet_ids = JSON.parse(row.pet_ids_json) as string[];
  }
  return result;
}

function formatGrant(row: GrantRow) {
  return {
    grant_id: row.grant_id,
    helper_id: row.helper_id,
    device_ids: JSON.parse(row.device_ids_json) as string[],
    actions: JSON.parse(row.actions_json) as string[],
    not_before: row.not_before,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

export function createGatewayServer(options: GatewayServerOptions): Server {
  const { db, mqtt, auth, schemas, signingKey, publicBrokerUrl, caCertPem } = options;
  const nowFn = options.now ?? (() => Date.now());

  const server = createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;

      // Public liveness endpoint.
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          mqtt_connected: mqtt.isConnected,
        });
        return;
      }

      // Public key lookup for verifying care event signatures (§10).
      const keyMatch = /^\/v1\/keys\/([^/]+)$/.exec(pathname);
      if (method === "GET" && keyMatch) {
        const kid = decodeURIComponent(keyMatch[1]!);
        if (kid !== signingKey.kid) {
          sendError(res, 404, "not_found", "Key not found");
          return;
        }
        sendJson(res, 200, {
          kid: signingKey.kid,
          jwk: signingKey.publicJwk,
          pem: signingKey.publicPem,
        });
        return;
      }

      // All other endpoints require a valid owner or active helper bearer token.
      const principal = auth.authenticate(req.headers.authorization);
      if (!principal) {
        sendError(res, 401, "unauthorized", "Valid bearer token required");
        return;
      }

      // --- Devices ---
      if (method === "POST" && pathname === "/v1/devices") {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        const body = await readJsonBody(req);
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 64) : "Pet Device";
        const deviceId = randomId("dev", 12);
        const password = randomSecret(32); // 256-bit key
        const nowIso = formatUtcTimestamp(nowFn());

        await mqtt.brokerAdmin.provisionDevice(deviceId, password);
        db.createDevice(deviceId, name, nowIso);

        sendJson(res, 201, {
          device_id: deviceId,
          name,
          broker_url: publicBrokerUrl,
          password,
          ca_cert: caCertPem,
          created_at: nowIso,
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/devices") {
        if (!hasAction(principal, "read")) {
          sendError(res, 403, "forbidden", "Read action required");
          return;
        }
        const rows =
          principal.role === "owner" ? db.listDevices() : db.listDevices(principal.device_ids);
        sendJson(res, 200, {
          devices: rows.map((row) => formatDevice(row, principal)),
        });
        return;
      }

      const deviceMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
      if (deviceMatch) {
        const deviceId = deviceMatch[1]!;
        if (!canAccessDevice(principal, deviceId)) {
          // Return 404 (not 403) so helpers cannot enumerate foreign device IDs.
          sendError(res, 404, "not_found", "Device not found");
          return;
        }

        if (method === "GET") {
          if (!hasAction(principal, "read")) {
            sendError(res, 403, "forbidden", "Read action required");
            return;
          }
          const row = db.getDevice(deviceId);
          if (!row) {
            sendError(res, 404, "not_found", "Device not found");
            return;
          }
          sendJson(res, 200, formatDevice(row, principal));
          return;
        }

        if (method === "DELETE") {
          if (principal.role !== "owner") {
            sendError(res, 403, "forbidden", "Owner access required");
            return;
          }
          const row = db.getDevice(deviceId);
          if (!row) {
            sendError(res, 404, "not_found", "Device not found");
            return;
          }
          await mqtt.brokerAdmin.revokeDevice(deviceId);
          db.unpairDevice(deviceId, formatUtcTimestamp(nowFn()));
          sendJson(res, 200, { device_id: deviceId, unpaired: true });
          return;
        }
      }

      const petsMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})\/pets$/.exec(pathname);
      if (method === "PUT" && petsMatch) {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        const deviceId = petsMatch[1]!;
        const body = await readJsonBody(req);
        if (!Array.isArray(body.pet_ids) || !body.pet_ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)) {
          sendError(res, 400, "invalid", "pet_ids must be an array of non-empty strings");
          return;
        }
        const updated = db.setDevicePets(deviceId, body.pet_ids, formatUtcTimestamp(nowFn()));
        if (!updated) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        sendJson(res, 200, { device_id: deviceId, pet_ids: body.pet_ids });
        return;
      }

      const eventsMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})\/events$/.exec(pathname);
      if (method === "GET" && eventsMatch) {
        const deviceId = eventsMatch[1]!;
        if (!canAccessDevice(principal, deviceId)) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        if (!hasAction(principal, "read")) {
          sendError(res, 403, "forbidden", "Read action required");
          return;
        }
        const device = db.getDevice(deviceId);
        if (!device) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        const sinceSeq = Number(url.searchParams.get("since_seq") ?? "0") || 0;
        const limit = Number(url.searchParams.get("limit") ?? "100") || 100;
        // §9: Omit tracker.zone events for helpers (location data).
        const rows = db.listEvents(deviceId, sinceSeq, limit, principal.role !== "owner");
        sendJson(res, 200, {
          events: rows.map((r) => JSON.parse(r.payload_json)),
        });
        return;
      }

      const careEventsMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})\/care-events$/.exec(pathname);
      if (method === "GET" && careEventsMatch) {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        const deviceId = careEventsMatch[1]!;
        const device = db.getDevice(deviceId);
        if (!device) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        const rows = db.listCareEvents(deviceId);
        sendJson(res, 200, {
          care_events: rows.map((r) => JSON.parse(r.payload_json)),
        });
        return;
      }

      const commandsMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})\/commands$/.exec(pathname);
      if (method === "POST" && commandsMatch) {
        const deviceId = commandsMatch[1]!;
        if (!canAccessDevice(principal, deviceId)) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        if (!hasAction(principal, "feed")) {
          sendError(res, 403, "forbidden", "Feed action required");
          return;
        }
        const device = db.getDevice(deviceId);
        if (!device) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }

        const body = await readJsonBody(req);
        // §6: Re-check grant and device after async body read in case access was revoked mid-request.
        if (!auth.authenticate(req.headers.authorization)) {
          sendError(res, 401, "unauthorized", "Valid bearer token required");
          return;
        }
        if (!db.getDevice(deviceId)) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        // §4.4: Gateway sets actor from authenticated credential, never caller-supplied value.
        if ("actor" in body || "confirmed_by" in body) {
          sendError(res, 400, "invalid", "actor and confirmed_by cannot be supplied by the caller");
          return;
        }

        const cmdType = body.type;
        if (typeof cmdType !== "string") {
          sendError(res, 400, "invalid", "type is required");
          return;
        }
        if (principal.role === "helper" && cmdType !== "feeder.feed") {
          sendError(res, 403, "not_allowed", "Helpers may only send feeder.feed");
          return;
        }

        const commandId =
          body.command_id !== undefined ? body.command_id : randomId("cmd", 12);
        if (typeof commandId !== "string" || !MESSAGE_ID_RE.test(commandId)) {
          sendError(res, 400, "invalid", "command_id must match ^[A-Za-z0-9_-]{8,64}$");
          return;
        }

        const nowMs = nowFn();
        const ttlRaw = body.expires_in_s !== undefined ? Number(body.expires_in_s) : DEFAULT_COMMAND_TTL_S;
        if (!Number.isFinite(ttlRaw) || ttlRaw <= 0 || ttlRaw > MAX_COMMAND_TTL_S) {
          sendError(res, 400, "invalid", `expires_in_s must be between 1 and ${MAX_COMMAND_TTL_S}`);
          return;
        }

        let expiresAtMs = nowMs + Math.floor(ttlRaw) * 1000;
        // §6: Helper command expiry MUST NOT exceed the grant's expiry.
        if (principal.role === "helper") {
          expiresAtMs = Math.min(expiresAtMs, principal.expires_at_ms);
          if (expiresAtMs <= nowMs) {
            sendError(res, 401, "unauthorized", "Grant expired");
            return;
          }
        }

        const grantId = principal.role === "helper" ? principal.grant_id : null;
        const actor =
          principal.role === "owner"
            ? { type: "owner", id: principal.id }
            : { type: "helper", id: principal.id, grant_id: principal.grant_id };

        // Check if this command_id was already recorded before issuing a new expiry or publishing.
        const existing = db.getCommand(commandId);
        if (existing) {
          const existingPayload = JSON.parse(existing.payload_json) as Record<string, unknown>;
          const sameParams =
            body.params !== undefined &&
            typeof body.params === "object" &&
            body.params !== null &&
            canonicalizeJson(existingPayload.params) === canonicalizeJson(body.params);
          if (
            existing.device_id !== deviceId ||
            existing.actor_type !== principal.role ||
            existing.actor_id !== principal.id ||
            existing.grant_id !== grantId ||
            existing.type !== cmdType ||
            !sameParams
          ) {
            sendError(
              res,
              409,
              "conflict",
              "command_id already used with a different device, actor, type, or params",
            );
            return;
          }

          const existingReply = existing.reply_json ? JSON.parse(existing.reply_json) : null;
          if (existingReply !== null || nowMs >= Date.parse(existing.expires_at)) {
            // Do not republish an answered or expired command (avoids late replay after device eviction).
            sendJson(res, 200, {
              command_id: existing.command_id,
              device_id: existing.device_id,
              type: existing.type,
              issued_at: existing.issued_at,
              expires_at: existing.expires_at,
              command: existingPayload,
              reply: existingReply,
              replayed: true,
            });
            return;
          }

          // §4.5: Before expiry with no reply, republish the stored payload unchanged.
          await mqtt.publishCommand(existingPayload);
          sendJson(res, 202, {
            command_id: existing.command_id,
            device_id: existing.device_id,
            type: existing.type,
            issued_at: existing.issued_at,
            expires_at: existing.expires_at,
            command: existingPayload,
            replayed: true,
          });
          return;
        }

        const command: Record<string, unknown> = {
          aipap_version: "0.2",
          device_id: deviceId,
          command_id: commandId,
          type: cmdType,
          actor,
          issued_at: formatUtcTimestamp(nowMs),
          expires_at: formatUtcTimestamp(expiresAtMs),
          params: body.params,
        };

        if (!schemas.command(command)) {
          sendError(res, 400, "invalid", "Command failed AIPAP 0.2 schema validation");
          return;
        }

        // §6: Refuse immediately when broker is down so nothing is stored or queued past revocation.
        if (!mqtt.isConnected) {
          sendError(res, 503, "broker_unavailable", "MQTT broker is unavailable");
          return;
        }

        db.upsertCommand({
          command_id: commandId,
          device_id: deviceId,
          type: cmdType,
          actor_type: principal.role,
          actor_id: principal.id,
          grant_id: grantId,
          payload_json: JSON.stringify(command),
          issued_at: command.issued_at as string,
          expires_at: command.expires_at as string,
        });

        await mqtt.publishCommand(command);

        sendJson(res, 202, {
          command_id: commandId,
          device_id: deviceId,
          type: cmdType,
          issued_at: command.issued_at,
          expires_at: command.expires_at,
          command,
        });
        return;
      }

      const cmdStatusMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{8,64})\/commands\/([A-Za-z0-9_-]{8,64})$/.exec(
        pathname,
      );
      if (method === "GET" && cmdStatusMatch) {
        const [, deviceId, commandId] = cmdStatusMatch;
        if (!canAccessDevice(principal, deviceId!)) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        const row = db.getCommand(commandId!);
        if (!row || row.device_id !== deviceId) {
          sendError(res, 404, "not_found", "Command not found");
          return;
        }
        if (
          principal.role === "helper" &&
          !hasAction(principal, "read") &&
          row.grant_id !== principal.grant_id
        ) {
          sendError(res, 403, "forbidden", "Read action required to view other commands");
          return;
        }
        sendJson(res, 200, {
          command_id: row.command_id,
          device_id: row.device_id,
          type: row.type,
          actor_type: row.actor_type,
          issued_at: row.issued_at,
          expires_at: row.expires_at,
          reply: row.reply_json ? JSON.parse(row.reply_json) : null,
          replied_at: row.replied_at,
        });
        return;
      }

      // --- Grants (temporary helper access, §6) ---
      if (method === "POST" && pathname === "/v1/grants") {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        const body = await readJsonBody(req);
        const helperId = body.helper_id;
        const deviceIds = body.device_ids;
        const actions = body.actions;
        const expiresAt = body.expires_at;
        const nowMs = nowFn();
        const notBefore = body.not_before !== undefined ? body.not_before : formatUtcTimestamp(nowMs);

        if (typeof helperId !== "string" || !MESSAGE_ID_RE.test(helperId)) {
          sendError(res, 400, "invalid", "helper_id must match ^[A-Za-z0-9_-]{8,64}$");
          return;
        }
        if (
          !Array.isArray(deviceIds) ||
          deviceIds.length === 0 ||
          !deviceIds.every((id) => typeof id === "string" && MESSAGE_ID_RE.test(id))
        ) {
          sendError(res, 400, "invalid", "device_ids must be a non-empty array of device ids");
          return;
        }
        if (
          !Array.isArray(actions) ||
          actions.length === 0 ||
          !actions.every((a) => a === "read" || a === "feed")
        ) {
          sendError(res, 400, "invalid", "actions must contain 'read' and/or 'feed'");
          return;
        }
        const notBeforeMs = parseStrictUtcTimestamp(notBefore);
        const expiresAtMs = parseStrictUtcTimestamp(expiresAt);
        if (notBeforeMs === null) {
          sendError(res, 400, "invalid", "not_before must be a UTC timestamp in YYYY-MM-DDTHH:MM:SSZ form");
          return;
        }
        if (expiresAtMs === null) {
          sendError(res, 400, "invalid", "expires_at is required in UTC YYYY-MM-DDTHH:MM:SSZ form");
          return;
        }
        if (expiresAtMs <= notBeforeMs) {
          sendError(res, 400, "invalid", "expires_at must be after not_before");
          return;
        }
        for (const id of deviceIds) {
          if (!db.getDevice(id)) {
            sendError(res, 404, "not_found", `Device ${id} not found`);
            return;
          }
        }

        const grantId = randomId("grt", 12);
        const token = randomSecret(32);
        const tokenHash = sha256Hex(token);
        const createdAt = formatUtcTimestamp(nowMs);

        db.createGrant({
          grant_id: grantId,
          helper_id: helperId,
          token_hash: tokenHash,
          device_ids: [...new Set(deviceIds)],
          actions: [...new Set(actions)],
          not_before: notBefore as string,
          expires_at: expiresAt as string,
          created_at: createdAt,
        });

        sendJson(res, 201, {
          grant_id: grantId,
          token,
          helper_id: helperId,
          device_ids: [...new Set(deviceIds)],
          actions: [...new Set(actions)],
          not_before: notBefore as string,
          expires_at: expiresAt as string,
          created_at: createdAt,
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/grants") {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        sendJson(res, 200, {
          grants: db.listGrants().map(formatGrant),
        });
        return;
      }

      const revokeMatch = /^\/v1\/grants\/([A-Za-z0-9_-]{8,64})(?:\/revoke)?$/.exec(pathname);
      if (
        revokeMatch &&
        ((method === "DELETE" && !pathname.endsWith("/revoke")) ||
          (method === "POST" && pathname.endsWith("/revoke")))
      ) {
        if (principal.role !== "owner") {
          sendError(res, 403, "forbidden", "Owner access required");
          return;
        }
        const grantId = revokeMatch[1]!;
        const grant = db.getGrantById(grantId);
        if (!grant) {
          sendError(res, 404, "not_found", "Grant not found");
          return;
        }
        const nowIso = formatUtcTimestamp(nowFn());
        db.revokeGrant(grantId, nowIso);
        sendJson(res, 200, {
          grant_id: grantId,
          revoked_at: grant.revoked_at ?? nowIso,
        });
        return;
      }

      sendError(res, 404, "not_found", "Route not found");
    } catch (error) {
      if (error instanceof BrokerUnavailableError) {
        sendError(res, 503, "broker_unavailable", error.message);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message === "BODY_TOO_LARGE") {
        sendError(res, 413, "payload_too_large", "Request body too large");
      } else if (message === "INVALID_JSON" || error instanceof SyntaxError) {
        sendError(res, 400, "invalid", "Invalid JSON body");
      } else {
        sendError(res, 500, "internal_error", "Internal server error");
      }
    }
  });

  return server;
}
