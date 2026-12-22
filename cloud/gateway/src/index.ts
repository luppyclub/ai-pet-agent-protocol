import { readFileSync } from "node:fs";
import { Authenticator } from "./auth.js";
import { loadConfig } from "./config.js";
import { loadOrCreateSigningKey } from "./crypto.js";
import { GatewayDatabase } from "./db.js";
import { GatewayMqtt } from "./mqtt.js";
import { startPetlibroBridge, type PetlibroBridge } from "./petlibro-bridge.js";
import { loadDeviceSchemas } from "./schemas.js";
import { createGatewayServer } from "./server.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const caCertPem = readFileSync(cfg.caCertPath, "utf8");
  const schemas = loadDeviceSchemas(cfg.schemasDir);
  const signingKey = loadOrCreateSigningKey(cfg.signingKeyPath, cfg.signingKid);
  const db = new GatewayDatabase(cfg.dbPath);

  const mqtt = new GatewayMqtt({
    brokerUrl: cfg.brokerUrl,
    username: cfg.brokerUsername,
    password: cfg.brokerPassword,
    caCert: caCertPem,
    db,
    schemas,
    signingKey,
    useMosquittoDynsec: true,
  });

  await mqtt.waitUntilReady();

  let petlibroBridge: PetlibroBridge | null = null;
  if (cfg.petlibroBridge) {
    petlibroBridge = startPetlibroBridge(
      {
        brokerUrl: cfg.petlibroBridge.brokerUrl,
        username: cfg.petlibroBridge.username,
        password: cfg.petlibroBridge.password,
        db,
        allowedSerials: cfg.petlibroBridge.allowedSerials,
        gramsPerPortion: cfg.petlibroBridge.gramsPerPortion,
      },
      {
        onConnected: () => {
          console.log("Petlibro read-only bridge connected (bridged, not conformant; not tested on real hardware)");
        },
        onUnreachable: () => {
          console.warn("Petlibro read-only bridge broker not reachable yet; gateway continues and will keep reconnecting");
        },
      },
    );
  }

  const auth = new Authenticator(cfg.ownerToken, cfg.ownerId, db);
  const server = createGatewayServer({
    db,
    mqtt,
    auth,
    schemas,
    signingKey,
    publicBrokerUrl: cfg.publicBrokerUrl,
    caCertPem,
    ownerId: cfg.ownerId,
    publicUrl: cfg.publicUrl,
    onFeedRequestCreated: (notice) => {
      console.log(
        `[feed-request] pending id=${notice.request_id} device=${notice.device_id} amount_g=${notice.amount_g} expires_at=${notice.expires_at} code=${notice.confirm_code} url=${notice.confirm_url}`,
      );
    },
  });

  await new Promise<void>((resolve) => {
    server.listen(cfg.httpPort, cfg.httpHost, () => resolve());
  });

  console.log(`AIPAP gateway listening on http://${cfg.httpHost}:${cfg.httpPort}`);

  const shutdown = async () => {
    server.close();
    if (petlibroBridge) {
      await petlibroBridge.close();
    }
    await mqtt.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
