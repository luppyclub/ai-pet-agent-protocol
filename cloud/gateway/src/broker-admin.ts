import type { MqttClient } from "mqtt";

export interface BrokerAdmin {
  provisionDevice(deviceId: string, password: string): Promise<void>;
  revokeDevice(deviceId: string): Promise<void>;
}

/**
 * Configures Mosquitto Dynamic Security Plugin over $CONTROL/dynamic-security/v1
 * so every device gets its own credential and strict per-device topic ACLs
 * matching docs/DEVICES.md §3.2.
 */
export class MosquittoDynsecAdmin implements BrokerAdmin {
  private readonly pending = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private subscribed = false;

  constructor(private readonly client: MqttClient) {
    this.client.on("message", (topic, payload) => {
      if (topic !== "$CONTROL/dynamic-security/v1/response") return;
      let parsed: { responses?: Array<{ command?: string; error?: string; correlationData?: string }> };
      try {
        parsed = JSON.parse(payload.toString("utf8")) as typeof parsed;
      } catch {
        return;
      }
      for (const resp of parsed.responses ?? []) {
        const key = resp.correlationData;
        if (!key) continue;
        const entry = this.pending.get(key);
        if (!entry) continue;
        this.pending.delete(key);
        clearTimeout(entry.timer);
        if (resp.error && !resp.error.includes("already exists") && !resp.error.includes("not found")) {
          entry.reject(new Error(`Mosquitto dynsec ${resp.command ?? "cmd"} failed: ${resp.error}`));
        } else {
          entry.resolve();
        }
      }
    });
  }

  private async ensureSubscribed(): Promise<void> {
    if (this.subscribed) return;
    await new Promise<void>((resolve, reject) => {
      this.client.subscribe("$CONTROL/dynamic-security/v1/response", { qos: 1 }, (err) => {
        if (err) reject(err);
        else {
          this.subscribed = true;
          resolve();
        }
      });
    });
  }

  private async sendCommands(
    commands: Array<Record<string, unknown>>,
    correlationPrefix: string,
  ): Promise<void> {
    await this.ensureSubscribed();
    const withIds: Array<Record<string, unknown> & { correlationData: string }> = commands.map(
      (cmd, idx) => ({
        ...cmd,
        correlationData: `${correlationPrefix}:${idx}:${Date.now()}`,
      }),
    );

    const waiters = withIds.map(
      (cmd) =>
        new Promise<void>((resolve, reject) => {
          const id = cmd.correlationData;
          const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Timed out waiting for Mosquitto dynsec response for ${String(cmd.command)}`));
          }, 10_000);
          this.pending.set(id, { resolve, reject, timer });
        }),
    );

    await new Promise<void>((resolve, reject) => {
      this.client.publish(
        "$CONTROL/dynamic-security/v1",
        JSON.stringify({ commands: withIds }),
        { qos: 1 },
        (err) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });

    await Promise.all(waiters);
  }

  /** Ensures the gateway's own broker role has full aipap/v0/+/# access. */
  async ensureGatewayRole(gatewayUsername: string): Promise<void> {
    const rolename = "aipap-gateway";
    await this.sendCommands(
      [
        {
          command: "createRole",
          rolename,
          textname: "AIPAP Gateway",
          acls: [
            { acltype: "publishClientSend", topic: "aipap/v0/+/command", allow: true },
            { acltype: "publishClientSend", topic: "aipap/v0/+/event/ack", allow: true },
            { acltype: "subscribePattern", topic: "aipap/v0/+/availability", allow: true },
            { acltype: "subscribePattern", topic: "aipap/v0/+/description", allow: true },
            { acltype: "subscribePattern", topic: "aipap/v0/+/state", allow: true },
            { acltype: "subscribePattern", topic: "aipap/v0/+/event", allow: true },
            { acltype: "subscribePattern", topic: "aipap/v0/+/reply", allow: true },
            { acltype: "publishClientReceive", topic: "aipap/v0/+/availability", allow: true },
            { acltype: "publishClientReceive", topic: "aipap/v0/+/description", allow: true },
            { acltype: "publishClientReceive", topic: "aipap/v0/+/state", allow: true },
            { acltype: "publishClientReceive", topic: "aipap/v0/+/event", allow: true },
            { acltype: "publishClientReceive", topic: "aipap/v0/+/reply", allow: true },
          ],
        },
        {
          command: "addClientRole",
          username: gatewayUsername,
          rolename,
          priority: 1,
        },
      ],
      "gw-role",
    );
  }

  async provisionDevice(deviceId: string, password: string): Promise<void> {
    const prefix = `aipap/v0/${deviceId}`;
    const rolename = `device:${deviceId}`;
    await this.sendCommands(
      [
        {
          command: "createRole",
          rolename,
          textname: `AIPAP device ${deviceId}`,
          acls: [
            { acltype: "publishClientSend", topic: `${prefix}/availability`, allow: true },
            { acltype: "publishClientSend", topic: `${prefix}/description`, allow: true },
            { acltype: "publishClientSend", topic: `${prefix}/state`, allow: true },
            { acltype: "publishClientSend", topic: `${prefix}/event`, allow: true },
            { acltype: "publishClientSend", topic: `${prefix}/reply`, allow: true },
            { acltype: "subscribeLiteral", topic: `${prefix}/command`, allow: true },
            { acltype: "subscribeLiteral", topic: `${prefix}/event/ack`, allow: true },
            { acltype: "publishClientReceive", topic: `${prefix}/command`, allow: true },
            { acltype: "publishClientReceive", topic: `${prefix}/event/ack`, allow: true },
          ],
        },
        {
          command: "createClient",
          username: deviceId,
          password,
          clientid: deviceId,
          roles: [{ rolename, priority: 1 }],
        },
      ],
      `pair:${deviceId}`,
    );
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const rolename = `device:${deviceId}`;
    await this.sendCommands(
      [
        { command: "deleteClient", username: deviceId },
        { command: "deleteRole", rolename },
      ],
      `unpair:${deviceId}`,
    );
  }
}
