import { constantTimeHexEqual, sha256Hex } from "./crypto.js";
import type { GatewayDatabase, GrantRow } from "./db.js";

export type GrantPrincipalType = "helper" | "assistant";
export type GrantAction = "read" | "feed" | "feed_request";

export type Principal =
  | {
      role: "owner";
      id: string;
    }
  | {
      role: "helper" | "assistant";
      id: string;
      grant_id: string;
      device_ids: string[];
      actions: string[];
      expires_at: string;
      expires_at_ms: number;
    };

export class Authenticator {
  private readonly ownerTokenHash: string;

  constructor(
    ownerToken: string,
    private readonly ownerId: string,
    private readonly db: GatewayDatabase,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (ownerToken.length < 24) {
      throw new Error("Owner token must be at least 24 characters");
    }
    this.ownerTokenHash = sha256Hex(ownerToken);
  }

  authenticate(authHeader: string | undefined): Principal | null {
    if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) return null;

    const hash = sha256Hex(token);
    if (constantTimeHexEqual(hash, this.ownerTokenHash)) {
      return { role: "owner", id: this.ownerId };
    }

    const grant = this.db.getGrantByTokenHash(hash);
    if (!grant) return null;
    return this.validateActiveGrant(grant);
  }

  /**
   * §6: Check revocation and validity window on every request.
   */
  private validateActiveGrant(grant: GrantRow): Principal | null {
    if (grant.revoked_at !== null) return null;
    const nowMs = this.now();
    const notBeforeMs = Date.parse(grant.not_before);
    const expiresAtMs = Date.parse(grant.expires_at);
    if (Number.isNaN(notBeforeMs) || Number.isNaN(expiresAtMs)) return null;
    if (nowMs < notBeforeMs || nowMs >= expiresAtMs) return null;

    const deviceIds = JSON.parse(grant.device_ids_json) as string[];
    const actions = JSON.parse(grant.actions_json) as string[];
    const role: GrantPrincipalType = grant.principal_type === "assistant" ? "assistant" : "helper";
    return {
      role,
      id: grant.helper_id,
      grant_id: grant.grant_id,
      device_ids: deviceIds,
      actions,
      expires_at: grant.expires_at,
      expires_at_ms: expiresAtMs,
    };
  }
}

export function canAccessDevice(principal: Principal, deviceId: string): boolean {
  if (principal.role === "owner") return true;
  return principal.device_ids.includes(deviceId);
}

export function hasAction(principal: Principal, action: GrantAction): boolean {
  if (principal.role === "owner") return true;
  return principal.actions.includes(action);
}
