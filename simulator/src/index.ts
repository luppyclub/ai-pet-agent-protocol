import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Feeder } from "./feeder.js";
import { FeederMqttClient } from "./mqtt-client.js";
import { FileFeederStore } from "./storage.js";

interface StoredCredentials {
  device_id: string;
  password: string;
  broker_url?: string;
}

async function loadOrPairCredentials(): Promise<{
  deviceId: string;
  password: string;
  brokerUrl: string;
}> {
  const envDeviceId = process.env.AIPAP_DEVICE_ID;
  const envPassword = process.env.AIPAP_DEVICE_PASSWORD;
  const envBrokerUrl = process.env.AIPAP_BROKER_URL ?? "mqtts://mosquitto:8883";

  if (envDeviceId && envPassword) {
    return { deviceId: envDeviceId, password: envPassword, brokerUrl: envBrokerUrl };
  }

  const credsFile = process.env.AIPAP_CREDENTIALS_FILE ?? "/data/credentials.json";
  if (existsSync(credsFile)) {
    const saved = JSON.parse(readFileSync(credsFile, "utf8")) as StoredCredentials;
    return {
      deviceId: saved.device_id,
      password: saved.password,
      brokerUrl: envBrokerUrl || saved.broker_url || "mqtts://mosquitto:8883",
    };
  }

  const pairUrl = process.env.AIPAP_PAIR_GATEWAY_URL;
  const tokenFile = process.env.AIPAP_OWNER_TOKEN_FILE;
  if (!pairUrl || !tokenFile) {
    throw new Error(
      "Provide AIPAP_DEVICE_ID and AIPAP_DEVICE_PASSWORD, or AIPAP_PAIR_GATEWAY_URL and AIPAP_OWNER_TOKEN_FILE for first-time pairing",
    );
  }

  // Wait briefly for the gateway HTTP endpoint to become ready.
  const ownerToken = readFileSync(tokenFile, "utf8").trim();
  let lastError: unknown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`${pairUrl.replace(/\/$/, "")}/v1/devices`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: process.env.AIPAP_DEVICE_NAME ?? "Virtual Feeder" }),
      });
      if (!response.ok) {
        throw new Error(`Pairing failed with status ${response.status}`);
      }
      const paired = (await response.json()) as {
        device_id: string;
        password: string;
        broker_url: string;
      };
      mkdirSync(path.dirname(credsFile), { recursive: true });
      writeFileSync(
        credsFile,
        JSON.stringify(
          {
            device_id: paired.device_id,
            password: paired.password,
            broker_url: envBrokerUrl,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      return {
        deviceId: paired.device_id,
        password: paired.password,
        brokerUrl: envBrokerUrl,
      };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw new Error(`Could not pair virtual feeder: ${String(lastError)}`);
}

async function main(): Promise<void> {
  const caCertPath = process.env.AIPAP_CA_CERT;
  if (!caCertPath) {
    throw new Error("AIPAP_CA_CERT is required (TLS certificate verification cannot be disabled)");
  }
  const caCert = readFileSync(caCertPath);
  const stateFile = process.env.AIPAP_STATE_FILE ?? "/data/feeder-state.json";
  const { deviceId, password, brokerUrl } = await loadOrPairCredentials();

  const feeder = new Feeder({
    deviceId,
    store: new FileFeederStore(stateFile),
    capability: {
      step_g: Number(process.env.AIPAP_STEP_G ?? 5),
      ceiling: {
        portion_max_g: Number(process.env.AIPAP_CEILING_PORTION_G ?? 60),
        daily_max_g: Number(process.env.AIPAP_CEILING_DAILY_G ?? 200),
      },
      schedule_max_entries: Number(process.env.AIPAP_SCHEDULE_MAX_ENTRIES ?? 8),
      sensing: (process.env.AIPAP_SENSING as "none" | "motor" | "weight" | undefined) ?? "motor",
    },
    dispenseDurationMs: Number(process.env.AIPAP_DISPENSE_MS ?? 50),
  });

  const client = new FeederMqttClient({
    brokerUrl,
    password,
    caCert,
    feeder,
    eventRetryMs: Number(process.env.AIPAP_EVENT_RETRY_MS ?? 60_000),
    scheduleTickMs: Number(process.env.AIPAP_SCHEDULE_TICK_MS ?? 1000),
  });

  console.log(`Virtual feeder started (device_id=${deviceId})`);

  const shutdown = async () => {
    await client.close(true);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
