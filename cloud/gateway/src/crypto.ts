import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function randomId(prefix: string, bytes = 12): string {
  // Base64url characters match ^[A-Za-z0-9_-]{8,64}$
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

export function randomSecret(bytes = 32): string {
  // 256 bits >= 128-bit requirement in docs/DEVICES.md §3.3
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Minimal RFC 8785 JSON Canonicalization Scheme (JCS) serializer for care events (§10).
 * Handles plain objects (lexicographically sorted UTF-16 code unit keys), arrays,
 * strings, finite numbers, booleans, and null.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in JCS");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
  }
  throw new Error(`Unsupported JCS value type: ${typeof value}`);
}

export interface SigningKeyPair {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicJwk: Record<string, unknown>;
  publicPem: string;
}

export function loadOrCreateSigningKey(keyPath: string, kid: string): SigningKeyPair {
  let privateKey: KeyObject;
  let publicKey: KeyObject;

  if (existsSync(keyPath)) {
    const pem = readFileSync(keyPath, "utf8");
    privateKey = createPrivateKey(pem);
    publicKey = createPublicKey(privateKey);
  } else {
    const generated = generateKeyPairSync("ed25519");
    privateKey = generated.privateKey;
    publicKey = generated.publicKey;
    mkdirSync(path.dirname(keyPath), { recursive: true });
    writeFileSync(
      keyPath,
      privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      { mode: 0o600 },
    );
  }

  return {
    kid,
    privateKey,
    publicKey,
    publicJwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig" },
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

/** Sign an unsigned care event per docs/DEVICES.md §10 (Ed25519 over RFC 8785 JCS). */
export function signCareEvent(eventWithoutSignature: Record<string, unknown>, key: SigningKeyPair): string {
  const canonical = canonicalizeJson(eventWithoutSignature);
  const sig = sign(null, Buffer.from(canonical, "utf8"), key.privateKey);
  return `ed25519:${sig.toString("base64url")}`;
}
