import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  Authenticator,
  canAccessDevice,
  hasAction,
  sanitizeEventForPrincipal,
  sanitizeStateForPrincipal,
  type GrantPrincipalType,
  type Principal,
} from "./auth.js";
import {
  CONFIRM_PAGE_HEADERS,
  renderConfirmErrorPage,
  renderConfirmInboxPage,
  renderConfirmPage,
  type ConfirmPageSession,
} from "./confirm-page.js";
import {
  canonicalizeJson,
  constantTimeHexEqual,
  randomId,
  randomSecret,
  sha256Hex,
  type SigningKeyPair,
} from "./crypto.js";
import type { CommandRow, ConfirmSessionRow, DeviceRow, FeedRequestRow, GatewayDatabase, GrantRow } from "./db.js";
import { handleMcpPostRequest, summarizeFeedRequest, type FeedRequestCreatedNotice } from "./mcp.js";
import { BrokerUnavailableError, formatUtcTimestamp, type GatewayMqtt } from "./mqtt.js";
import type { DeviceSchemaValidators } from "./schemas.js";

const MAX_HTTP_BODY_BYTES = 16_384;
const MAX_MCP_BODY_BYTES = 65_536;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const DEFAULT_COMMAND_TTL_S = 60;
const MAX_COMMAND_TTL_S = 600;
const CONFIRM_REPLY_WAIT_MS = 5000;
const CONFIRM_SESSION_COOKIE = "aipap_confirm_session";
const CONFIRM_SESSION_TTL_S = 12 * 3600;
const CONFIRM_TICKET_TTL_S = 120;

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
  ownerId?: string;
  publicUrl?: string;
  onFeedRequestCreated?: (notice: FeedRequestCreatedNotice) => void;
  now?: () => number;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    ...CONFIRM_PAGE_HEADERS,
    "content-length": Buffer.byteLength(html),
    ...extraHeaders,
  });
  res.end(html);
}

function sendRedirect(res: ServerResponse, location: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(303, {
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    ...extraHeaders,
  });
  res.end();
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function isSecureRequest(req: IncomingMessage, publicUrl?: string): boolean {
  if (publicUrl && publicUrl.startsWith("https://")) return true;
  const proto = req.headers["x-forwarded-proto"];
  return proto === "https";
}

function buildSessionCookie(token: string, maxAgeS: number, secure: boolean): string {
  return `${CONFIRM_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/confirm; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) return {};
  const parsed = JSON.parse(raw.toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON");
  }
  return parsed as Record<string, unknown>;
}

async function readFormBody(req: IncomingMessage): Promise<URLSearchParams> {
  const raw = await readRawBody(req, MAX_HTTP_BODY_BYTES);
  return new URLSearchParams(raw.toString("utf8"));
}

function formatDevice(row: DeviceRow, principal: Principal) {
  const description = row.description_json ? JSON.parse(row.description_json) : null;
  const rawState = row.state_json ? JSON.parse(row.state_json) : null;
  const isBridged = row.bridge_source !== null;
  const result: Record<string, unknown> = {
    device_id: row.device_id,
    name: row.name,
    availability: row.availability,
    description,
    state: sanitizeStateForPrincipal(rawState, principal.role),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (isBridged) {
    result.bridged = true;
    result.read_only = true;
    result.conformance = "bridged, not conformant";
    result.bridge_source = row.bridge_source;
  }
  if (principal.role === "owner") {
    result.pet_ids = JSON.parse(row.pet_ids_json) as string[];
  }
  return result;
}

function formatGrant(row: GrantRow) {
  return {
    grant_id: row.grant_id,
    helper_id: row.helper_id,
    principal_type: row.principal_type === "assistant" ? "assistant" : "helper",
    device_ids: JSON.parse(row.device_ids_json) as string[],
    actions: JSON.parse(row.actions_json) as string[],
    not_before: row.not_before,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

function formatFeedRequest(
  row: FeedRequestRow,
  nowMs: number,
  publicUrl?: string,
  command?: CommandRow,
) {
  const baseUrl = publicUrl ? publicUrl.replace(/\/$/, "") : "";
  const summary = summarizeFeedRequest(row, command, nowMs);
  return {
    request_id: row.request_id,
    device_id: row.device_id,
    amount_g: row.amount_g,
    reason: row.reason,
    assistant_id: row.assistant_id,
    status: summary.status,
    outcome: summary.outcome,
    created_at: row.created_at,
    expires_at: row.expires_at,
    confirmed_at: row.confirmed_at,
    denied_at: row.denied_at,
    confirmed_by: row.confirmed_by_json ? JSON.parse(row.confirmed_by_json) : null,
    command_id: row.command_id,
    reply: summary.reply,
    replied_at: summary.replied_at,
    command_status_url: row.command_id
      ? `${baseUrl}/v1/devices/${row.device_id}/commands/${row.command_id}`
      : null,
    confirm_url: `${baseUrl}/confirm/${row.request_id}`,
  };
}

function effectiveFeedRequestStatus(row: FeedRequestRow, nowMs: number): string {
  if (row.status === "pending" && nowMs >= Date.parse(row.expires_at)) return "expired";
  return row.status;
}

export function createGatewayServer(options: GatewayServerOptions): Server {
  const { db, mqtt, auth, schemas, signingKey, publicBrokerUrl, caCertPem, publicUrl, onFeedRequestCreated } = options;
  const ownerId = options.ownerId ?? "usr_owner_local";
  const nowFn = options.now ?? (() => Date.now());

  type DecisionAuthResult =
    | { ok: true; principal: Principal | null; expectedCodeHash?: string }
    | { ok: false; status: number; code: string; message: string };

  function resolveDecisionAuth(
    requestId: string,
    authHeader: string | undefined,
    codeInput: string | undefined,
  ): DecisionAuthResult {
    if (authHeader !== undefined) {
      const principal = auth.authenticate(authHeader);
      if (!principal) {
        return { ok: false, status: 401, code: "unauthorized", message: "Valid bearer token required" };
      }
      if (principal.role === "assistant") {
        return { ok: false, status: 403, code: "forbidden", message: "Assistants cannot confirm or deny feed requests" };
      }
      if (!hasAction(principal, "feed")) {
        return { ok: false, status: 403, code: "forbidden", message: "Feed action required to confirm or deny requests" };
      }
      const existing = db.getFeedRequest(requestId);
      if (!existing || !canAccessDevice(principal, existing.device_id)) {
        return { ok: false, status: 404, code: "not_found", message: "Feed request not found" };
      }
      return { ok: true, principal };
    }

    const code = typeof codeInput === "string" ? codeInput.trim() : "";
    if (!code) {
      return {
        ok: false,
        status: 401,
        code: "unauthorized",
        message: "Provide an owner/helper bearer token or the one-time confirmation code",
      };
    }
    return { ok: true, principal: null, expectedCodeHash: sha256Hex(code) };
  }

  async function executeConfirm(
    requestId: string,
    decisionAuth: Extract<DecisionAuthResult, { ok: true }>,
  ): Promise<
    | { ok: true; status: 202; data: Record<string, unknown> }
    | { ok: false; status: number; code: string; message: string; command_id?: string }
  > {
    if (!mqtt.isConnected) {
      return { ok: false, status: 503, code: "broker_unavailable", message: "MQTT broker is unavailable" };
    }

    const nowMs = nowFn();
    const nowIso = formatUtcTimestamp(nowMs);
    let publishedCommand: Record<string, unknown> | null = null;

    const confirmedBy =
      decisionAuth.principal === null
        ? { type: "owner" as const, id: ownerId }
        : decisionAuth.principal.role === "owner"
          ? { type: "owner" as const, id: decisionAuth.principal.id }
          : {
              type: "helper" as const,
              id: decisionAuth.principal.id,
              grant_id: decisionAuth.principal.grant_id,
            };

    const result = db.confirmFeedRequest({
      requestId,
      nowMs,
      nowIso,
      expectedCodeHash: decisionAuth.expectedCodeHash,
      buildCommand: (row) => {
        if (decisionAuth.principal && !canAccessDevice(decisionAuth.principal, row.device_id)) {
          return null;
        }
        let expiresAtMs = Math.min(nowMs + DEFAULT_COMMAND_TTL_S * 1000, Date.parse(row.expires_at));
        if (decisionAuth.principal?.role === "helper") {
          expiresAtMs = Math.min(expiresAtMs, decisionAuth.principal.expires_at_ms);
        }
        if (row.grant_id !== null) {
          const originGrant = db.getGrantById(row.grant_id);
          if (!originGrant) return null;
          expiresAtMs = Math.min(expiresAtMs, Date.parse(originGrant.expires_at));
        }
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
          return null;
        }

        const commandId = randomId("cmd", 12);
        const command: Record<string, unknown> = {
          aipap_version: "0.2",
          device_id: row.device_id,
          command_id: commandId,
          type: "feeder.feed",
          actor: { type: "assistant", id: row.assistant_id },
          confirmed_by: confirmedBy,
          issued_at: nowIso,
          expires_at: formatUtcTimestamp(expiresAtMs),
          params: { amount_g: row.amount_g },
        };
        if (!schemas.command(command)) {
          throw new Error("COMMAND_SCHEMA_INVALID");
        }
        publishedCommand = command;
        return {
          command_id: commandId,
          type: "feeder.feed",
          actor_type: "assistant",
          actor_id: row.assistant_id,
          grant_id: row.grant_id,
          confirmed_by_json: JSON.stringify(confirmedBy),
          payload_json: JSON.stringify(command),
          issued_at: command.issued_at as string,
          expires_at: command.expires_at as string,
        };
      },
    });

    if (result.outcome === "not_found") {
      return { ok: false, status: 404, code: "not_found", message: "Feed request not found" };
    }
    if (result.outcome === "already_handled") {
      return { ok: false, status: 409, code: "already_handled", message: `Feed request already ${result.status}` };
    }
    if (result.outcome === "expired") {
      return { ok: false, status: 410, code: "expired", message: "Feed request expired" };
    }
    if (result.outcome === "grant_inactive") {
      return { ok: false, status: 410, code: "grant_inactive", message: "Associated grant is no longer active" };
    }
    if (result.outcome === "invalid_code") {
      return { ok: false, status: 403, code: "invalid_code", message: "Invalid one-time confirmation code" };
    }
    if (result.outcome === "read_only") {
      return {
        ok: false,
        status: 403,
        code: "not_allowed",
        message: "Bridged device is read-only and not conformant; commands are disabled",
      };
    }

    const cmd = publishedCommand!;
    try {
      await mqtt.publishCommand(cmd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "MQTT broker is unavailable";
      // §4.5 & §7: Do not roll back or issue a new command_id; outcome is unknown.
      return {
        ok: false,
        status: 503,
        code: "broker_unavailable",
        message: `${msg} (outcome unknown; do not retry blindly)`,
        command_id: cmd.command_id as string,
      };
    }

    return {
      ok: true,
      status: 202,
      data: {
        ...formatFeedRequest(result.request, nowMs, publicUrl),
        command: cmd,
      },
    };
  }

  type HumanPrincipal =
    | { role: "owner"; id: string }
    | {
        role: "helper";
        id: string;
        grant_id: string;
        device_ids: string[];
        actions: string[];
        expires_at: string;
        expires_at_ms: number;
      };

  function toHumanPrincipal(principal: Principal): HumanPrincipal | null {
    if (principal.role === "owner") return principal;
    if (principal.role === "helper") {
      return { ...principal, role: "helper" };
    }
    return null;
  }

  type ResolvedConfirmSession = {
    session: ConfirmSessionRow;
    principal: HumanPrincipal;
    pageSession: ConfirmPageSession;
  };

  function resolvePrincipalFromRecord(record: {
    role: "owner" | "helper";
    principal_id: string;
    grant_id: string | null;
    owner_token_hash: string | null;
  }): HumanPrincipal | null {
    if (record.role === "owner") {
      if (!record.owner_token_hash || !auth.isOwnerTokenHashCurrent(record.owner_token_hash)) {
        return null;
      }
      return { role: "owner", id: record.principal_id };
    }
    if (!record.grant_id) return null;
    const grant = db.getGrantById(record.grant_id);
    if (!grant || grant.revoked_at !== null || grant.principal_type === "assistant") return null;
    const nowMs = nowFn();
    const notBeforeMs = Date.parse(grant.not_before);
    const expiresAtMs = Date.parse(grant.expires_at);
    if (Number.isNaN(notBeforeMs) || Number.isNaN(expiresAtMs) || nowMs < notBeforeMs || nowMs >= expiresAtMs) {
      return null;
    }
    const actions = JSON.parse(grant.actions_json) as string[];
    if (!actions.includes("feed")) return null;
    return {
      role: "helper",
      id: grant.helper_id,
      grant_id: grant.grant_id,
      device_ids: JSON.parse(grant.device_ids_json) as string[],
      actions,
      expires_at: grant.expires_at,
      expires_at_ms: expiresAtMs,
    };
  }

  function createBrowserSession(
    principal: HumanPrincipal,
    req: IncomingMessage,
  ): { cookie: string; pageSession: ConfirmPageSession } {
    const nowMs = nowFn();
    let expiresAtMs = nowMs + CONFIRM_SESSION_TTL_S * 1000;
    if (principal.role === "helper") {
      expiresAtMs = Math.min(expiresAtMs, principal.expires_at_ms);
    }
    const maxAgeS = Math.max(1, Math.floor((expiresAtMs - nowMs) / 1000));
    const rawToken = randomSecret(32);
    db.createConfirmSession({
      session_id: randomId("ses", 12),
      token_hash: sha256Hex(rawToken),
      role: principal.role,
      principal_id: principal.id,
      grant_id: principal.role === "helper" ? principal.grant_id : null,
      owner_token_hash: principal.role === "owner" ? auth.getOwnerTokenHash() : null,
      created_at: formatUtcTimestamp(nowMs),
      expires_at: formatUtcTimestamp(expiresAtMs),
    });
    const csrfToken = sha256Hex(`${rawToken}:csrf`);
    return {
      cookie: buildSessionCookie(rawToken, maxAgeS, isSecureRequest(req, publicUrl)),
      pageSession: { role: principal.role, principalId: principal.id, csrfToken },
    };
  }

  function resolveConfirmSession(req: IncomingMessage): ResolvedConfirmSession | null {
    const rawToken = parseCookie(req.headers.cookie, CONFIRM_SESSION_COOKIE);
    if (!rawToken) return null;
    const session = db.getConfirmSessionByTokenHash(sha256Hex(rawToken));
    if (!session || session.revoked_at !== null) return null;
    if (nowFn() >= Date.parse(session.expires_at)) return null;
    const principal = resolvePrincipalFromRecord(session);
    if (!principal) return null;
    return {
      session,
      principal,
      pageSession: {
        role: principal.role,
        principalId: principal.id,
        csrfToken: sha256Hex(`${rawToken}:csrf`),
      },
    };
  }

  // Publishing a command says nothing about its outcome (§4.5), so wait briefly for the device's reply.
  async function waitForCommandReply(commandId: string): Promise<CommandRow | undefined> {
    const deadline = Date.now() + CONFIRM_REPLY_WAIT_MS;
    let command = db.getCommand(commandId);
    while (!command?.reply_json && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      command = db.getCommand(commandId);
    }
    return command;
  }

  function executeDeny(
    requestId: string,
    decisionAuth: Extract<DecisionAuthResult, { ok: true }>,
  ):
    | { ok: true; status: 200; data: Record<string, unknown> }
    | { ok: false; status: number; code: string; message: string } {
    const nowMs = nowFn();
    const nowIso = formatUtcTimestamp(nowMs);
    const result = db.denyFeedRequest({
      requestId,
      nowMs,
      nowIso,
      expectedCodeHash: decisionAuth.expectedCodeHash,
    });
    if (result.outcome === "not_found") {
      return { ok: false, status: 404, code: "not_found", message: "Feed request not found" };
    }
    if (result.outcome === "already_handled") {
      return { ok: false, status: 409, code: "already_handled", message: `Feed request already ${result.status}` };
    }
    if (result.outcome === "expired") {
      return { ok: false, status: 410, code: "expired", message: "Feed request expired" };
    }
    if (result.outcome === "invalid_code") {
      return { ok: false, status: 403, code: "invalid_code", message: "Invalid one-time confirmation code" };
    }
    return {
      ok: true,
      status: 200,
      data: formatFeedRequest(result.request, nowMs, publicUrl),
    };
  }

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

      // Human confirmation inbox & session endpoints (never accept assistant tokens).
      if (pathname === "/confirm" && method === "GET") {
        const resolved = resolveConfirmSession(req);
        if (!resolved) {
          sendHtml(res, 200, renderConfirmInboxPage({ session: null }));
          return;
        }
        const nowMs = nowFn();
        const nowIso = formatUtcTimestamp(nowMs);
        const rows =
          resolved.principal.role === "owner"
            ? db.listFeedRequests(undefined, "pending", nowIso)
            : db.listFeedRequests(resolved.principal.device_ids, "pending", nowIso);
        const requests = rows.map((request) => ({
          request,
          deviceName: db.getDevice(request.device_id)?.name ?? request.device_id,
        }));
        sendHtml(res, 200, renderConfirmInboxPage({ session: resolved.pageSession, requests }));
        return;
      }

      if (pathname === "/confirm/login" && method === "POST") {
        const form = await readFormBody(req);
        const token = form.get("token")?.trim() ?? "";
        const principal = auth.authenticate(token ? `Bearer ${token}` : undefined);
        if (!principal) {
          sendHtml(
            res,
            401,
            renderConfirmInboxPage({
              session: null,
              notice: { kind: "err", text: "Valid owner or helper bearer token required." },
            }),
          );
          return;
        }
        if (principal.role === "assistant" || !hasAction(principal, "feed")) {
          sendHtml(
            res,
            403,
            renderConfirmInboxPage({
              session: null,
              notice: { kind: "err", text: "Assistants and read-only grants cannot sign in to confirm feeds." },
            }),
          );
          return;
        }
        const human = toHumanPrincipal(principal);
        if (!human) {
          sendHtml(
            res,
            403,
            renderConfirmInboxPage({
              session: null,
              notice: { kind: "err", text: "Assistants and read-only grants cannot sign in to confirm feeds." },
            }),
          );
          return;
        }
        const { cookie } = createBrowserSession(human, req);
        sendRedirect(res, "/confirm", { "set-cookie": cookie });
        return;
      }

      if (pathname === "/confirm/logout" && method === "POST") {
        const resolved = resolveConfirmSession(req);
        const form = await readFormBody(req);
        const csrf = form.get("csrf_token") ?? "";
        if (resolved && !constantTimeHexEqual(sha256Hex(csrf), sha256Hex(resolved.pageSession.csrfToken))) {
          sendHtml(res, 403, renderConfirmErrorPage("Invalid request", "CSRF check failed."));
          return;
        }
        if (resolved) {
          db.revokeConfirmSession(resolved.session.session_id, formatUtcTimestamp(nowFn()));
        }
        sendRedirect(res, "/confirm", {
          "set-cookie": buildSessionCookie("", 0, isSecureRequest(req, publicUrl)),
        });
        return;
      }

      const signInMatch = /^\/confirm\/sign-in\/([A-Za-z0-9_-]{16,128})$/.exec(pathname);
      if (signInMatch && method === "GET") {
        const nowMs = nowFn();
        const ticket = db.consumeConfirmTicket(sha256Hex(signInMatch[1]!), nowMs, formatUtcTimestamp(nowMs));
        if (!ticket) {
          sendHtml(
            res,
            403,
            renderConfirmErrorPage("Invalid sign-in link", "This sign-in link is invalid, expired, or already used."),
          );
          return;
        }
        const principal = resolvePrincipalFromRecord(ticket);
        if (!principal) {
          sendHtml(
            res,
            403,
            renderConfirmErrorPage("Sign-in denied", "The owner token or helper grant for this link is no longer active."),
          );
          return;
        }
        const human = toHumanPrincipal(principal);
        if (!human) {
          sendHtml(
            res,
            403,
            renderConfirmInboxPage({
              session: null,
              notice: { kind: "err", text: "Assistants and read-only grants cannot sign in to confirm feeds." },
            }),
          );
          return;
        }
        const { cookie } = createBrowserSession(human, req);
        sendRedirect(res, "/confirm", { "set-cookie": cookie });
        return;
      }

      // Human confirmation page for pending assistant feed requests (§7).
      const confirmPageMatch = /^\/confirm\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
      if (confirmPageMatch) {
        const requestId = confirmPageMatch[1]!;
        const resolvedSession = resolveConfirmSession(req);
        if (method === "GET") {
          const row = db.getFeedRequest(requestId);
          if (!row) {
            sendHtml(res, 404, renderConfirmErrorPage("Request not found", "No feed request matches this ID."));
            return;
          }
          const device = db.getDevice(row.device_id);
          const nowMs = nowFn();
          const command = row.command_id ? db.getCommand(row.command_id) : undefined;
          const summary = summarizeFeedRequest(row, command, nowMs);
          sendHtml(
            res,
            200,
            renderConfirmPage({
              request: row,
              deviceName: device?.name ?? row.device_id,
              effectiveStatus: summary.status,
              notice: row.status === "confirmed" ? summary.notice : undefined,
              session: resolvedSession?.pageSession ?? null,
            }),
          );
          return;
        }
        if (method === "POST") {
          const form = await readFormBody(req);
          const token = form.get("token")?.trim() ?? "";
          const code = form.get("code")?.trim() ?? "";
          const remember = form.get("remember") === "1";
          const action = form.get("action");
          const rowBefore = db.getFeedRequest(requestId);
          if (!rowBefore) {
            sendHtml(res, 404, renderConfirmErrorPage("Request not found", "No feed request matches this ID."));
            return;
          }
          const device = db.getDevice(rowBefore.device_id);
          const deviceName = device?.name ?? rowBefore.device_id;

          let decisionAuth: DecisionAuthResult;
          let extraHeaders: Record<string, string> | undefined;
          let activePageSession: ConfirmPageSession | null = resolvedSession?.pageSession ?? null;

          if (token || req.headers.authorization !== undefined) {
            const authHeader = token ? `Bearer ${token}` : req.headers.authorization;
            decisionAuth = resolveDecisionAuth(requestId, authHeader, undefined);
            if (decisionAuth.ok && remember && decisionAuth.principal) {
              const human = toHumanPrincipal(decisionAuth.principal);
              if (human) {
                const created = createBrowserSession(human, req);
                extraHeaders = { "set-cookie": created.cookie };
                activePageSession = created.pageSession;
              }
            }
          } else if (code) {
            decisionAuth = resolveDecisionAuth(requestId, undefined, code);
          } else if (resolvedSession) {
            const csrf = form.get("csrf_token") ?? "";
            if (!constantTimeHexEqual(sha256Hex(csrf), sha256Hex(resolvedSession.pageSession.csrfToken))) {
              sendHtml(
                res,
                403,
                renderConfirmPage({
                  request: rowBefore,
                  deviceName,
                  effectiveStatus: effectiveFeedRequestStatus(rowBefore, nowFn()),
                  notice: { kind: "err", text: "CSRF check failed. Reload the page and try again." },
                  session: resolvedSession.pageSession,
                }),
              );
              return;
            }
            if (!canAccessDevice(resolvedSession.principal, rowBefore.device_id)) {
              decisionAuth = { ok: false, status: 404, code: "not_found", message: "Feed request not found" };
            } else {
              decisionAuth = { ok: true, principal: resolvedSession.principal };
            }
          } else {
            decisionAuth = {
              ok: false,
              status: 401,
              code: "unauthorized",
              message: "Sign in first, or provide your bearer token or the one-time confirmation code",
            };
          }

          if (!decisionAuth.ok) {
            sendHtml(
              res,
              decisionAuth.status,
              renderConfirmPage({
                request: rowBefore,
                deviceName,
                effectiveStatus: effectiveFeedRequestStatus(rowBefore, nowFn()),
                notice: { kind: "err", text: decisionAuth.message },
                session: activePageSession,
              }),
              extraHeaders,
            );
            return;
          }

          if (action === "deny") {
            const denied = executeDeny(requestId, decisionAuth);
            const rowAfter = db.getFeedRequest(requestId) ?? rowBefore;
            sendHtml(
              res,
              denied.ok ? 200 : denied.status,
              renderConfirmPage({
                request: rowAfter,
                deviceName,
                effectiveStatus: effectiveFeedRequestStatus(rowAfter, nowFn()),
                notice: denied.ok
                  ? { kind: "warn", text: "Feed request denied. No command was sent." }
                  : { kind: "err", text: denied.message },
                session: activePageSession,
              }),
              extraHeaders,
            );
            return;
          }

          if (action === "confirm") {
            const confirmed = await executeConfirm(requestId, decisionAuth);
            const rowAfter = db.getFeedRequest(requestId) ?? rowBefore;
            const commandRow =
              confirmed.ok && rowAfter.command_id ? await waitForCommandReply(rowAfter.command_id) : undefined;
            const summary = summarizeFeedRequest(rowAfter, commandRow, nowFn());
            sendHtml(
              res,
              confirmed.ok ? 200 : confirmed.status,
              renderConfirmPage({
                request: rowAfter,
                deviceName,
                effectiveStatus: summary.status,
                notice: confirmed.ok ? summary.notice : { kind: "err", text: confirmed.message },
                session: activePageSession,
              }),
              extraHeaders,
            );
            return;
          }

          sendHtml(
            res,
            400,
            renderConfirmPage({
              request: rowBefore,
              deviceName,
              effectiveStatus: effectiveFeedRequestStatus(rowBefore, nowFn()),
              notice: { kind: "err", text: "Unknown form action." },
              session: activePageSession,
            }),
            extraHeaders,
          );
          return;
        }
      }

      // One-time code OR human bearer token confirmation/denial API (§7).
      const feedDecisionMatch = /^\/v1\/feed-requests\/([A-Za-z0-9_-]{8,64})\/(confirm|deny)$/.exec(pathname);
      if (method === "POST" && feedDecisionMatch) {
        const [, requestId, decision] = feedDecisionMatch;
        const body = await readJsonBody(req);
        const codeInput = typeof body.code === "string" ? body.code : undefined;
        const decisionAuth = resolveDecisionAuth(requestId!, req.headers.authorization, codeInput);
        if (!decisionAuth.ok) {
          sendError(res, decisionAuth.status, decisionAuth.code, decisionAuth.message);
          return;
        }
        if (decision === "deny") {
          const denied = executeDeny(requestId!, decisionAuth);
          if (!denied.ok) {
            sendError(res, denied.status, denied.code, denied.message);
            return;
          }
          sendJson(res, denied.status, denied.data);
          return;
        }
        const confirmed = await executeConfirm(requestId!, decisionAuth);
        if (!confirmed.ok) {
          sendJson(res, confirmed.status, {
            error: {
              code: confirmed.code,
              message: confirmed.message,
              ...(confirmed.command_id ? { command_id: confirmed.command_id } : {}),
            },
          });
          return;
        }
        const rowAfter = db.getFeedRequest(requestId!)!;
        const commandRow = rowAfter.command_id ? await waitForCommandReply(rowAfter.command_id) : undefined;
        const nowMs = nowFn();
        const summary = summarizeFeedRequest(rowAfter, commandRow, nowMs);
        const httpStatus = summary.reply !== null ? 200 : 202;
        sendJson(res, httpStatus, {
          ...formatFeedRequest(rowAfter, nowMs, publicUrl, commandRow),
          command: confirmed.data.command,
          message: summary.notice.text,
        });
        return;
      }

      // MCP Streamable HTTP endpoint (stateless). Accepts assistant grants only (§7).
      if (pathname === "/mcp") {
        const principal = auth.authenticate(req.headers.authorization);
        if (!principal) {
          sendError(res, 401, "unauthorized", "Valid bearer token required");
          return;
        }
        if (principal.role !== "assistant") {
          sendError(
            res,
            403,
            "forbidden",
            "MCP requires an assistant grant (principal_type: 'assistant'). Create one with POST /v1/grants so the assistant cannot confirm its own requests.",
          );
          return;
        }
        if (method !== "POST") {
          sendJson(
            res,
            405,
            {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
              id: null,
            },
            { allow: "POST" },
          );
          return;
        }
        const body = await readJsonBody(req, MAX_MCP_BODY_BYTES);
        // Re-check auth after async body read in case grant was revoked mid-request.
        const currentPrincipal = auth.authenticate(req.headers.authorization);
        if (!currentPrincipal) {
          sendError(res, 401, "unauthorized", "Valid bearer token required");
          return;
        }
        if (currentPrincipal.role !== "assistant") {
          sendError(
            res,
            403,
            "forbidden",
            "MCP requires an assistant grant (principal_type: 'assistant').",
          );
          return;
        }
        await handleMcpPostRequest({
          req,
          res,
          parsedBody: body,
          principal: currentPrincipal,
          options: {
            db,
            auth,
            publicUrl,
            now: nowFn,
            onFeedRequestCreated,
          },
        });
        return;
      }

      // All other endpoints require a valid owner, helper, or assistant bearer token.
      const principal = auth.authenticate(req.headers.authorization);
      if (!principal) {
        sendError(res, 401, "unauthorized", "Valid bearer token required");
        return;
      }

      // --- Single-use browser sign-in ticket for human confirmation UI (never assistants) ---
      if (method === "POST" && pathname === "/v1/confirm-sessions") {
        if (principal.role === "assistant" || !hasAction(principal, "feed")) {
          sendError(res, 403, "forbidden", "Owner or helper with feed action required");
          return;
        }
        const nowMs = nowFn();
        let expiresAtMs = nowMs + CONFIRM_TICKET_TTL_S * 1000;
        if (principal.role === "helper") {
          expiresAtMs = Math.min(expiresAtMs, principal.expires_at_ms);
        }
        if (expiresAtMs <= nowMs) {
          sendError(res, 401, "unauthorized", "Grant expired");
          return;
        }
        const ticket = randomSecret(24);
        const expiresAt = formatUtcTimestamp(expiresAtMs);
        db.createConfirmTicket({
          ticket_hash: sha256Hex(ticket),
          role: principal.role,
          principal_id: principal.id,
          grant_id: principal.role === "helper" ? principal.grant_id : null,
          owner_token_hash: principal.role === "owner" ? auth.getOwnerTokenHash() : null,
          created_at: formatUtcTimestamp(nowMs),
          expires_at: expiresAt,
        });
        const baseUrl = publicUrl ? publicUrl.replace(/\/$/, "") : "";
        sendJson(res, 201, {
          login_url: `${baseUrl}/confirm/sign-in/${ticket}`,
          expires_at: expiresAt,
          role: principal.role,
          principal_id: principal.id,
        });
        return;
      }

      // --- Pending feed requests (human read endpoints) ---
      if (method === "GET" && pathname === "/v1/feed-requests") {
        if (principal.role === "assistant" || !hasAction(principal, "feed")) {
          sendError(res, 403, "forbidden", "Owner or helper with feed action required");
          return;
        }
        const nowMs = nowFn();
        const nowIso = formatUtcTimestamp(nowMs);
        const statusParam = url.searchParams.get("status") ?? undefined;
        const allowedStatuses = new Set(["pending", "confirmed", "denied", "expired"]);
        const statusFilter = statusParam && allowedStatuses.has(statusParam) ? statusParam : undefined;
        const rows =
          principal.role === "owner"
            ? db.listFeedRequests(undefined, statusFilter, nowIso)
            : db.listFeedRequests(principal.device_ids, statusFilter, nowIso);
        sendJson(res, 200, {
          feed_requests: rows.map((r) =>
            formatFeedRequest(r, nowMs, publicUrl, r.command_id ? db.getCommand(r.command_id) : undefined),
          ),
        });
        return;
      }

      const feedReqMatch = /^\/v1\/feed-requests\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
      if (method === "GET" && feedReqMatch) {
        if (principal.role === "assistant" || !hasAction(principal, "feed")) {
          sendError(res, 403, "forbidden", "Owner or helper with feed action required");
          return;
        }
        const row = db.getFeedRequest(feedReqMatch[1]!);
        if (!row || !canAccessDevice(principal, row.device_id)) {
          sendError(res, 404, "not_found", "Feed request not found");
          return;
        }
        const command = row.command_id ? db.getCommand(row.command_id) : undefined;
        sendJson(res, 200, formatFeedRequest(row, nowFn(), publicUrl, command));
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
          if (row.bridge_source === null) {
            await mqtt.brokerAdmin.revokeDevice(deviceId);
          }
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
        const limit = Math.min(Number(url.searchParams.get("limit") ?? "100") || 100, 500);
        // §9 & SPEC §18: Omit tracker.zone events for helpers/assistants; strip exact pet weight for assistants.
        const rows = db.listEvents(deviceId, sinceSeq, limit, principal.role !== "owner");
        sendJson(res, 200, {
          events: rows.map((r) => sanitizeEventForPrincipal(JSON.parse(r.payload_json), principal.role)),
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
        if (device.bridge_source !== null) {
          sendError(
            res,
            403,
            "not_allowed",
            "Bridged device is read-only and not conformant; commands are disabled",
          );
          return;
        }

        const body = await readJsonBody(req);
        // §6: Re-check grant and device after async body read in case access was revoked mid-request.
        if (!auth.authenticate(req.headers.authorization)) {
          sendError(res, 401, "unauthorized", "Valid bearer token required");
          return;
        }
        const currentDevice = db.getDevice(deviceId);
        if (!currentDevice) {
          sendError(res, 404, "not_found", "Device not found");
          return;
        }
        if (currentDevice.bridge_source !== null) {
          sendError(
            res,
            403,
            "not_allowed",
            "Bridged device is read-only and not conformant; commands are disabled",
          );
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
          principal.role !== "owner" &&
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
        const principalTypeRaw = body.principal_type !== undefined ? body.principal_type : "helper";
        const deviceIds = body.device_ids;
        const actions = body.actions;
        const expiresAt = body.expires_at;
        const nowMs = nowFn();
        const notBefore = body.not_before !== undefined ? body.not_before : formatUtcTimestamp(nowMs);

        if (principalTypeRaw !== "helper" && principalTypeRaw !== "assistant") {
          sendError(res, 400, "invalid", "principal_type must be 'helper' or 'assistant'");
          return;
        }
        const principalType: GrantPrincipalType = principalTypeRaw;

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
        const allowedActions = principalType === "assistant" ? ["read", "feed_request"] : ["read", "feed"];
        if (
          !Array.isArray(actions) ||
          actions.length === 0 ||
          !actions.every((a) => typeof a === "string" && allowedActions.includes(a))
        ) {
          sendError(
            res,
            400,
            "invalid",
            principalType === "assistant"
              ? "assistant actions must contain 'read' and/or 'feed_request'"
              : "actions must contain 'read' and/or 'feed'",
          );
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
          principal_type: principalType,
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
          principal_type: principalType,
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
