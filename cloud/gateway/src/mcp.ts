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
import type { DeviceRow, GatewayDatabase } from "./db.js";
import { formatUtcTimestamp } from "./mqtt.js";

const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const DEFAULT_FEED_REQUEST_TTL_S = 300;
const MIN_FEED_REQUEST_TTL_S = 30;
const MAX_FEED_REQUEST_TTL_S = 600;
const MAX_FEED_AMOUNT_G = 10_000;
const FEEDER_STATE_NOTE =
  "For feeders, state.feeder.used_g is the grams counted against limits.daily_max_g in the last 24 hours (a rolling window, not since midnight). Only the owner can set limits, outside these tools.";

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
        "Create a pending feeding request. This does NOT dispense food or change limits/schedule/access. A human must confirm it via the gateway page or one-time code before any command is sent. The device still refuses an amount above its limits after confirmation, so check them with device_status first.",
      inputSchema: {
        device_id: z.string().regex(MESSAGE_ID_RE).describe("Opaque feeder device identifier"),
        amount_g: z
          .number()
          .int()
          .min(1)
          .max(MAX_FEED_AMOUNT_G)
          .describe("Requested portion in whole grams (checked by device limits on execution)"),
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
          "No food has been dispensed. A human must open confirm_url and enter their own token or the one-time code from the gateway log; never ask for either in chat. The device may still refuse the command, so a feed happened only if events_list shows a new feeder.dispensed event.",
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
