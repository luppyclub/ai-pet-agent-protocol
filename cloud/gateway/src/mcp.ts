import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  Authenticator,
  canAccessDevice,
  hasAction,
  sanitizeEventForPrincipal,
  sanitizeStateForPrincipal,
  type Principal,
} from "./auth.js";
import { randomId, randomSecret, sha256Hex } from "./crypto.js";
import type { CommandRow, DeviceRow, FeedRequestRow, GatewayDatabase } from "./db.js";
import { formatUtcTimestamp } from "./mqtt.js";

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const DEFAULT_FEED_REQUEST_TTL_S = 300;
const MIN_FEED_REQUEST_TTL_S = 30;
const MAX_FEED_REQUEST_TTL_S = 600;
const MAX_FEED_AMOUNT_G = 10_000;
const FEEDER_STATE_NOTE =
  "For feeders, state.feeder.used_g is the grams counted against limits.daily_max_g in the last 24 hours (a rolling window, not since midnight). Only the owner can set limits, outside these tools.";

export type FeedRequestOutcome =
  | "pending_confirmation"
  | "expired"
  | "denied"
  | "sent"
  | "unknown"
  | "done"
  | "rejected"
  | "failed";

export interface FeedRequestSummary {
  status: "pending" | "confirmed" | "denied" | "expired";
  outcome: FeedRequestOutcome;
  reply: Record<string, unknown> | null;
  replied_at: string | null;
  notice: { kind: "ok" | "warn" | "err"; text: string };
}

export function summarizeFeedRequest(
  row: FeedRequestRow,
  command: CommandRow | undefined,
  nowMs: number,
): FeedRequestSummary {
  const status: FeedRequestSummary["status"] =
    row.status === "pending" && nowMs >= Date.parse(row.expires_at) ? "expired" : row.status;

  if (status === "pending") {
    return {
      status,
      outcome: "pending_confirmation",
      reply: null,
      replied_at: null,
      notice: {
        kind: "warn",
        text: "Waiting for human confirmation. No food has been dispensed.",
      },
    };
  }
  if (status === "expired") {
    return {
      status,
      outcome: "expired",
      reply: null,
      replied_at: null,
      notice: {
        kind: "warn",
        text: "The request expired before confirmation. No command was sent.",
      },
    };
  }
  if (status === "denied") {
    return {
      status,
      outcome: "denied",
      reply: null,
      replied_at: null,
      notice: {
        kind: "warn",
        text: "Feed request denied. No command was sent.",
      },
    };
  }

  const reply = command?.reply_json ? (JSON.parse(command.reply_json) as Record<string, unknown>) : null;
  if (!reply) {
    const expiredWithoutReply = command ? nowMs >= Date.parse(command.expires_at) : false;
    return {
      status,
      outcome: expiredWithoutReply ? "unknown" : "sent",
      reply: null,
      replied_at: null,
      notice: {
        kind: "warn",
        text: expiredWithoutReply
          ? "The command expired without a reply from the device. The outcome is unknown: check the device events before requesting again."
          : "Confirmed once and sent, but the device has not replied yet. The outcome is unknown: check the device events before requesting again.",
      },
    };
  }

  const replyStatus = typeof reply.status === "string" ? reply.status : "";
  const reason = typeof reply.reason === "string" ? reply.reason : "unknown";
  if (replyStatus === "done") {
    const amount = typeof reply.dispensed_g === "number" ? `${reply.dispensed_g} g` : "food";
    return {
      status,
      outcome: "done",
      reply,
      replied_at: command?.replied_at ?? null,
      notice: { kind: "ok", text: `Confirmed once. The device dispensed ${amount}.` },
    };
  }
  if (replyStatus === "rejected") {
    return {
      status,
      outcome: "rejected",
      reply,
      replied_at: command?.replied_at ?? null,
      notice: { kind: "err", text: `The device refused the command (${reason}). No food was dispensed.` },
    };
  }
  return {
    status,
    outcome: "failed",
    reply,
    replied_at: command?.replied_at ?? null,
    notice: {
      kind: "err",
      text: `Dispensing did not finish (${reason}). Check the feeder before requesting again.`,
    },
  };
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface FeedRequestCreatedNotice {
  request_id: string;
  device_id: string;
  amount_g: number;
  assistant_id: string;
  expires_at: string;
  confirm_url: string;
  confirm_code: string;
}

export interface McpHandlerOptions {
  db: GatewayDatabase;
  auth: Authenticator;
  publicUrl?: string;
  now: () => number;
  onFeedRequestCreated?: (notice: FeedRequestCreatedNotice) => void;
}

function parseStrictUtcTimestamp(value: string): string | null {
  if (!UTC_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  if (formatUtcTimestamp(ms) !== value) return null;
  return value;
}

function formatDeviceForAssistant(row: DeviceRow): Record<string, unknown> {
  const description = row.description_json ? (JSON.parse(row.description_json) as Record<string, unknown>) : null;
  const rawState = row.state_json ? JSON.parse(row.state_json) : null;
  const capabilities =
    description && typeof description.capabilities === "object" && description.capabilities !== null
      ? Object.keys(description.capabilities)
      : [];
  const result: Record<string, unknown> = {
    device_id: row.device_id,
    name: row.name,
    availability: row.availability,
    capabilities,
    description,
    state: sanitizeStateForPrincipal(rawState, "assistant"),
    updated_at: row.updated_at,
  };
  if (row.bridge_source !== null) {
    result.bridged = true;
    result.read_only = true;
    result.conformance = "bridged, not conformant";
    result.bridge_source = row.bridge_source;
  }
  return result;
}

function jsonText(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function toolError(code: string, message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: { code, message } }) }],
  };
}

export function createAipapMcpServer(options: {
  principal: Principal;
  authHeader: string | undefined;
  db: GatewayDatabase;
  auth: Authenticator;
  publicUrl?: string;
  now: () => number;
  onFeedRequestCreated?: (notice: FeedRequestCreatedNotice) => void;
}): McpServer {
  const { authHeader, db, auth, publicUrl, now, onFeedRequestCreated } = options;
  const baseUrl = publicUrl ? publicUrl.replace(/\/$/, "") : "";

  const recheckAuth = (): Principal | null => {
    const current = auth.authenticate(authHeader);
    if (!current || current.role !== "assistant") return null;
    return current;
  };

  const server = new McpServer(
    { name: "aipap-gateway", version: "0.2.0" },
    { capabilities: { tools: {} }, maxToolInputElements: 64 },
  );

  // Tool 1: devices_list (read-only)
  server.registerTool(
    "devices_list",
    {
      title: "List pet devices",
      description: `List pet devices accessible to this token (read-only; location fields are omitted). ${FEEDER_STATE_NOTE}`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const current = recheckAuth();
      if (!current) return toolError("unauthorized", "Valid bearer token required");
      if (!hasAction(current, "read")) return toolError("forbidden", "Read action required");
      const rows = current.role === "owner" ? db.listDevices() : db.listDevices(current.device_ids);
      return jsonText({ devices: rows.map(formatDeviceForAssistant) });
    },
  );

  // Tool 2: device_status (read-only)
  server.registerTool(
    "device_status",
    {
      title: "Get pet device status",
      description: `Return description, latest state, and availability for one device (location fields are omitted). ${FEEDER_STATE_NOTE}`,
      inputSchema: {
        device_id: z.string().regex(MESSAGE_ID_RE).describe("Opaque device identifier"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ device_id }) => {
      const current = recheckAuth();
      if (!current) return toolError("unauthorized", "Valid bearer token required");
      if (!hasAction(current, "read")) return toolError("forbidden", "Read action required");
      if (!canAccessDevice(current, device_id)) return toolError("not_found", "Device not found");
      const row = db.getDevice(device_id);
      if (!row) return toolError("not_found", "Device not found");
      return jsonText(formatDeviceForAssistant(row));
    },
  );

  // Tool 3: events_list (read-only)
  server.registerTool(
    "events_list",
    {
      title: "List pet device events",
      description:
        "List stored events ordered oldest first (seq ascending). Pass 'since' when checking today's meals; when has_more is true, call again with since_seq set to next_since_seq. Events with occurred_at: null (device clock unset) are matched against received_at (returned beside each event). tracker.zone and exact weight_g fields are omitted. Note: feeder.dispensed means food left the hopper, not that the pet ate it.",
      inputSchema: {
        device_id: z.string().regex(MESSAGE_ID_RE).describe("Opaque device identifier"),
        since_seq: z.number().int().min(0).optional().describe("Return events with seq greater than this value"),
        since: z
          .string()
          .regex(UTC_TIMESTAMP_RE)
          .optional()
          .describe("Optional UTC lower bound on COALESCE(occurred_at, received_at) (YYYY-MM-DDTHH:MM:SSZ)"),
        type: z.string().min(1).max(64).optional().describe("Optional exact event type filter, e.g. feeder.dispensed"),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum events to return (default 100)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ device_id, since_seq, since, type, limit }) => {
      const current = recheckAuth();
      if (!current) return toolError("unauthorized", "Valid assistant bearer token required");
      if (!hasAction(current, "read")) return toolError("forbidden", "Read action required");
      if (!canAccessDevice(current, device_id)) return toolError("not_found", "Device not found");
      const device = db.getDevice(device_id);
      if (!device) return toolError("not_found", "Device not found");

      let sinceIso: string | undefined;
      if (since !== undefined) {
        const parsed = parseStrictUtcTimestamp(since);
        if (!parsed) return toolError("invalid", "since must be a valid UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)");
        sinceIso = parsed;
      }

      const pageSize = limit ?? 100;
      const fetched = db.listEvents(device_id, since_seq ?? 0, pageSize + 1, true, sinceIso, type);
      const hasMore = fetched.length > pageSize;
      const rows = hasMore ? fetched.slice(0, pageSize) : fetched;
      const nextSinceSeq = hasMore && rows.length > 0 ? rows[rows.length - 1]!.seq : null;

      return jsonText({
        device_id,
        events: rows.map((r) => {
          const sanitized = sanitizeEventForPrincipal(JSON.parse(r.payload_json), "assistant") as Record<
            string,
            unknown
          >;
          return { ...sanitized, received_at: r.received_at };
        }),
        has_more: hasMore,
        next_since_seq: nextSinceSeq,
      });
    },
  );

  // Tool 4: feed_request (creates a pending request; never dispenses directly)
  server.registerTool(
    "feed_request",
    {
      title: "Request a feed (requires human confirmation)",
      description:
        "Create a pending feeding request. This does NOT dispense food or change limits/schedule/access. A human must confirm it before any command is sent. Requests above the device's known portion or daily limits are rejected immediately; the device still checks its own limits on execution.",
      inputSchema: {
        device_id: z.string().regex(MESSAGE_ID_RE).describe("Opaque feeder device identifier"),
        amount_g: z
          .number()
          .int()
          .min(1)
          .max(MAX_FEED_AMOUNT_G)
          .describe("Requested portion in whole grams (checked against device limits)"),
        reason: z.string().max(200).optional().describe("Optional short note shown to the human reviewer"),
        expires_in_s: z
          .number()
          .int()
          .min(MIN_FEED_REQUEST_TTL_S)
          .max(MAX_FEED_REQUEST_TTL_S)
          .optional()
          .describe("Seconds until the pending request expires (30-600, default 300)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ device_id, amount_g, reason, expires_in_s }) => {
      const current = recheckAuth();
      if (!current) return toolError("unauthorized", "Valid bearer token required");
      if (!hasAction(current, "feed_request")) {
        return toolError("forbidden", "feed_request action required (read-only tokens cannot create feed requests)");
      }
      if (!canAccessDevice(current, device_id)) return toolError("not_found", "Device not found");
      const device = db.getDevice(device_id);
      if (!device) return toolError("not_found", "Device not found");
      if (device.bridge_source !== null) {
        return toolError(
          "not_allowed",
          "Bridged device is read-only and not conformant; feed requests are disabled",
        );
      }

      // Check known device limits up front (§5.3, §8.3) so invalid requests fail before asking a human.
      // The device still checks its own limits independently when executing any command.
      const rawState = parseJsonObject(device.state_json);
      const rawDesc = parseJsonObject(device.description_json);
      const feederState =
        rawState && typeof rawState.feeder === "object" && rawState.feeder !== null
          ? (rawState.feeder as {
              limits?: { portion_max_g?: number; daily_max_g?: number } | null;
              used_g?: number;
            })
          : null;
      const capsObj =
        rawDesc && typeof rawDesc.capabilities === "object" && rawDesc.capabilities !== null
          ? (rawDesc.capabilities as Record<string, unknown>)
          : null;
      const feederCaps =
        capsObj && typeof capsObj.feeder === "object" && capsObj.feeder !== null
          ? (capsObj.feeder as {
              step_g?: number;
              ceiling?: { portion_max_g?: number; daily_max_g?: number };
            })
          : null;

      if (feederState && feederState.limits === null) {
        return toolError(
          "limits_unset",
          "Device limits are not set. The owner must set limits before feeding. No feed request was created.",
        );
      }
      const portionMaxG =
        typeof feederState?.limits?.portion_max_g === "number"
          ? feederState.limits.portion_max_g
          : typeof feederCaps?.ceiling?.portion_max_g === "number"
            ? feederCaps.ceiling.portion_max_g
            : null;
      if (portionMaxG !== null && amount_g > portionMaxG) {
        return toolError(
          "portion_limit",
          `Requested ${amount_g} g exceeds the device portion limit of ${portionMaxG} g. No feed request was created.`,
        );
      }
      const stepG = typeof feederCaps?.step_g === "number" && feederCaps.step_g > 0 ? feederCaps.step_g : 0;
      const roundedG = stepG > 0 ? Math.floor(amount_g / stepG) * stepG : amount_g;
      if (stepG > 0 && roundedG === 0) {
        return toolError(
          "below_step",
          `Requested ${amount_g} g is below the device minimum step of ${stepG} g. No feed request was created.`,
        );
      }
      const dailyMaxG = typeof feederState?.limits?.daily_max_g === "number" ? feederState.limits.daily_max_g : null;
      const usedG = typeof feederState?.used_g === "number" ? feederState.used_g : null;
      if (dailyMaxG !== null && usedG !== null && usedG + roundedG > dailyMaxG) {
        const remainingG = Math.max(0, dailyMaxG - usedG);
        const amountLabel = roundedG === amount_g ? `${amount_g} g` : `${amount_g} g (rounded to ${roundedG} g)`;
        return toolError(
          "daily_limit",
          `Requested ${amountLabel} exceeds the remaining rolling 24-hour limit (${usedG} g of ${dailyMaxG} g used, ${remainingG} g left). No feed request was created.`,
        );
      }

      const nowMs = now();
      const ttlS = expires_in_s ?? DEFAULT_FEED_REQUEST_TTL_S;
      let expiresAtMs = nowMs + ttlS * 1000;
      if (current.role !== "owner") {
        expiresAtMs = Math.min(expiresAtMs, current.expires_at_ms);
        if (expiresAtMs <= nowMs) {
          return toolError("unauthorized", "Grant expired");
        }
      }

      const requestId = randomId("freq", 12);
      const confirmCode = randomSecret(12); // 96 bits of entropy; stored only as SHA-256 hash
      const createdAt = formatUtcTimestamp(nowMs);
      const expiresAt = formatUtcTimestamp(expiresAtMs);
      const assistantId = current.role === "assistant" ? current.id : "agt_mcp_assistant";
      const grantId = current.role === "assistant" ? current.grant_id : null;
      const trimmedReason = reason?.trim() ? reason.trim() : null;
      const confirmPath = `/confirm/${requestId}`;
      const confirmUrl = `${baseUrl}${confirmPath}`;

      db.createFeedRequest({
        request_id: requestId,
        device_id,
        amount_g,
        reason: trimmedReason,
        assistant_id: assistantId,
        grant_id: grantId,
        confirm_code_hash: sha256Hex(confirmCode),
        created_at: createdAt,
        expires_at: expiresAt,
      });

      onFeedRequestCreated?.({
        request_id: requestId,
        device_id,
        amount_g,
        assistant_id: assistantId,
        expires_at: expiresAt,
        confirm_url: confirmUrl,
        confirm_code: confirmCode,
      });

      // Never return confirm_code to the assistant; only a human channel receives it.
      return jsonText({
        status: "pending_confirmation",
        request_id: requestId,
        device_id,
        amount_g,
        expires_at: expiresAt,
        confirm_url: confirmUrl,
        message:
          "No food has been dispensed. A human must confirm at confirm_url (using their signed-in browser, bearer token, or one-time code); never ask for a token or code in chat. Check feed_request_status with request_id to see whether the request is pending, denied, expired, dispensed, refused, or failed.",
      });
    },
  );

  // Tool 5: feed_request_status (read-only; scoped strictly to this assistant's own grant)
  server.registerTool(
    "feed_request_status",
    {
      title: "Check status of a feed request",
      description:
        "Return the current status and device outcome (pending_confirmation, expired, denied, sent, unknown, done, rejected, or failed) for a feed request created with this assistant token. Never discloses confirmation codes or owner credentials. Note: done means food left the hopper, not that the pet ate it.",
      inputSchema: {
        request_id: z.string().regex(MESSAGE_ID_RE).describe("Feed request identifier returned by feed_request"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ request_id }) => {
      const current = recheckAuth();
      if (!current) return toolError("unauthorized", "Valid assistant bearer token required");
      if (!hasAction(current, "read") && !hasAction(current, "feed_request")) {
        return toolError("forbidden", "read or feed_request action required");
      }
      const row = db.getFeedRequest(request_id);
      const currentGrantId = current.role === "assistant" ? current.grant_id : null;
      if (!row || !canAccessDevice(current, row.device_id) || row.grant_id !== currentGrantId) {
        return toolError("not_found", "Feed request not found");
      }
      const command = row.command_id ? db.getCommand(row.command_id) : undefined;
      const summary = summarizeFeedRequest(row, command, now());
      return jsonText({
        request_id: row.request_id,
        device_id: row.device_id,
        amount_g: row.amount_g,
        status: summary.status,
        outcome: summary.outcome,
        created_at: row.created_at,
        expires_at: row.expires_at,
        confirmed_at: row.confirmed_at,
        denied_at: row.denied_at,
        command_id: row.command_id,
        reply: summary.reply,
        replied_at: summary.replied_at,
        message: summary.notice.text,
      });
    },
  );

  return server;
}

export async function handleMcpPostRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  parsedBody: unknown;
  principal: Principal;
  options: McpHandlerOptions;
}): Promise<void> {
  const { req, res, parsedBody, principal, options } = params;
  const server = createAipapMcpServer({
    principal,
    authHeader: req.headers.authorization,
    db: options.db,
    auth: options.auth,
    publicUrl: options.publicUrl,
    now: options.now,
    onFeedRequestCreated: options.onFeedRequestCreated,
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
