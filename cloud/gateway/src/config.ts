import { readFileSync } from "node:fs";

export interface GatewayConfig {
  httpHost: string;
  httpPort: number;
  dbPath: string;
  schemasDir: string;
  signingKeyPath: string;
  signingKid: string;
  brokerUrl: string;
  publicBrokerUrl: string;
  publicUrl: string;
  brokerUsername: string;
  brokerPassword: string;
  caCertPath: string;
  ownerId: string;
  ownerToken: string;
}

function readSecret(envValue: string | undefined, filePath: string | undefined, name: string): string {
  if (envValue && envValue.trim().length > 0) return envValue.trim();
  if (filePath && filePath.trim().length > 0) {
    const val = readFileSync(filePath.trim(), "utf8").trim();
    if (val.length > 0) return val;
  }
  throw new Error(`${name} is required (no default password or token is allowed)`);
}

export function loadConfig(): GatewayConfig {
  const brokerUrl = process.env.AIPAP_BROKER_URL ?? "mqtts://mosquitto:8883";
  if (!brokerUrl.startsWith("mqtts://")) {
    throw new Error("AIPAP_BROKER_URL must use mqtts:// (TLS 1.2+)");
  }

  const caCertPath = process.env.AIPAP_CA_CERT;
  if (!caCertPath) {
    throw new Error("AIPAP_CA_CERT is required");
  }

  const brokerUsername = process.env.AIPAP_BROKER_USERNAME;
  if (!brokerUsername) {
    throw new Error("AIPAP_BROKER_USERNAME is required");
  }

  const ownerToken = readSecret(
    process.env.AIPAP_OWNER_TOKEN,
    process.env.AIPAP_OWNER_TOKEN_FILE,
    "AIPAP_OWNER_TOKEN / AIPAP_OWNER_TOKEN_FILE",
  );
  if (ownerToken.length < 24) {
    throw new Error("Owner token must be at least 24 characters");
  }

  const brokerPassword = readSecret(
    process.env.AIPAP_BROKER_PASSWORD,
    process.env.AIPAP_BROKER_PASSWORD_FILE,
    "AIPAP_BROKER_PASSWORD / AIPAP_BROKER_PASSWORD_FILE",
  );

  return {
    httpHost: process.env.AIPAP_HTTP_HOST ?? "0.0.0.0",
    httpPort: Number(process.env.AIPAP_HTTP_PORT ?? "8080"),
    dbPath: process.env.AIPAP_DB_PATH ?? "/data/gateway.sqlite",
    schemasDir: process.env.AIPAP_SCHEMAS_DIR ?? "/app/schemas",
    signingKeyPath: process.env.AIPAP_SIGNING_KEY_PATH ?? "/data/keys/gateway-ed25519.pem",
    signingKid: process.env.AIPAP_SIGNING_KID ?? "gw_local#1",
    brokerUrl,
    publicBrokerUrl: process.env.AIPAP_PUBLIC_BROKER_URL ?? brokerUrl,
    publicUrl: (process.env.AIPAP_PUBLIC_URL ?? "").trim().replace(/\/$/, ""),
    brokerUsername,
    brokerPassword,
    caCertPath,
    ownerId: process.env.AIPAP_OWNER_ID ?? "usr_owner_local",
    ownerToken,
  };
}
