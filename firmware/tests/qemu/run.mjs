// Runs the Solo firmware on an emulated ESP32 (QEMU) against the gateway and broker of
// cloud/: pairing, description and state, commands, a refusal above the limit, a schedule
// run while the network is cut, and delivery afterwards. A second build with flash storage
// then checks that limits survive a power cycle.
//
// Needs a running cloud whose broker certificate names 10.0.2.2, plus `esphome` and
// Espressif's `qemu-system-xtensa` (path in QEMU) on this computer. See ../../README.md.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const esphomeDir = path.resolve(here, "../../esphome");
const work = path.resolve(here, "../build/qemu");
const gateway = process.env.AIPAP_GATEWAY ?? "http://127.0.0.1:8080";
const brokerPort = Number(process.env.AIPAP_MQTT_PORT ?? 8883);
const token = process.env.AIPAP_OWNER_TOKEN;
const qemu = process.env.QEMU ?? "qemu-system-xtensa";
assert.ok(token, "set AIPAP_OWNER_TOKEN to the owner token of the gateway");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = (text) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${text}`);

async function api(method, route, body) {
  const res = await fetch(`${gateway}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function waitFor(check, label, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

// A TCP pipe between the device and the broker, so the test can cut the network. TLS runs
// end to end through it.
const sockets = new Set();
let linkUp = true;
const proxy = net.createServer((device) => {
  if (!linkUp) return device.destroy();
  const broker = net.connect(brokerPort, "127.0.0.1");
  for (const [from, to] of [[device, broker], [broker, device]]) {
    sockets.add(from);
    from.pipe(to);
    from.on("error", () => to.destroy());
    from.on("close", () => {
      sockets.delete(from);
      to.destroy();
    });
  }
});
function cutLink() {
  linkUp = false;
  for (const socket of sockets) socket.destroy();
}

let emulator = null;
const flash = path.join(work, "flash.bin");
const serialLog = path.join(work, "serial.log");

function powerOn() {
  const out = openSync(serialLog, "a");
  emulator = spawn(
    qemu,
    [
      "-M", "esp32", "-nographic",
      "-drive", `file=${flash},if=mtd,format=raw`,
      "-nic", "user,model=open_eth",
      "-global", "driver=timer.esp32.timg,property=wdt_disable,value=true",
    ],
    { stdio: ["ignore", out, out] },
  );
  emulator.on("error", (error) => {
    console.error(`Cannot start ${qemu}: ${error.message}`);
    process.exit(1);
  });
}

async function powerOff() {
  if (!emulator || emulator.exitCode !== null) return;
  const gone = new Promise((resolve) => emulator.once("exit", resolve));
  emulator.kill("SIGKILL");
  await gone;
}

async function build(pairing, config) {
  mkdirSync(work, { recursive: true });
  copyFileSync(path.join(esphomeDir, "feeder-petkit-solo.yaml"), path.join(work, "feeder-petkit-solo.yaml"));
  for (const file of ["solo.qemu.yaml", "solo.qemu-ram.yaml"]) copyFileSync(path.join(here, file), path.join(work, file));
  rmSync(path.join(work, "components"), { force: true });
  symlinkSync(path.join(esphomeDir, "components"), path.join(work, "components"));
  // Throwaway values for this run; the image is never published.
  const secrets = {
    wifi_ssid: "unused",
    wifi_password: "unused-in-qemu",
    device_id: pairing.device_id,
    mqtt_broker: "10.0.2.2",
    mqtt_password: pairing.password,
    mqtt_ca_certificate: pairing.ca_cert,
    ota_password: "qemu-only",
    web_username: "owner",
    web_password: "qemu-only",
  };
  writeFileSync(
    path.join(work, "secrets.yaml"),
    Object.entries(secrets).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join(""),
    { mode: 0o600 },
  );
  // Not execFileSync: a blocked event loop would miss that the gateway closed an idle
  // connection, and the next request would fail on it.
  const compiler = spawn("esphome", ["compile", path.join(work, config)], { stdio: "inherit" });
  const code = await new Promise((resolve, reject) => compiler.on("error", reject).on("exit", resolve));
  assert.equal(code, 0, `esphome compile ${config} failed`);
  const image = path.join(work, ".esphome/build/aipap-feeder-solo/build/firmware.factory.bin");
  assert.ok(existsSync(image), `no factory image at ${image}`);
  copyFileSync(image, flash);
  truncateSync(flash, 4 * 1024 * 1024);
}

async function pair(name, config) {
  const paired = await api("POST", "/v1/devices", { name });
  assert.equal(paired.status, 201, "pairing");
  const id = paired.data.device_id;
  step(`paired ${id}, building ${config}`);
  await build(paired.data, config);
  const device = async () => (await api("GET", `/v1/devices/${id}`)).data;
  const online = (label) =>
    waitFor(async () => {
      const d = await device();
      return d.availability === "online" && d.description && d.state?.clock === "ok" && d;
    }, label);
  const events = async () => (await api("GET", `/v1/devices/${id}/events`)).data.events;
  const command = async (type, params, timeoutMs) => {
    const sent = await api("POST", `/v1/devices/${id}/commands`, { type, params });
    assert.equal(sent.status, 202, `${type}: ${JSON.stringify(sent.data)}`);
    return waitFor(
      async () => (await api("GET", `/v1/devices/${id}/commands/${sent.data.command_id}`)).data.reply,
      `reply to ${type}`,
      timeoutMs,
    );
  };

  return { id, device, online, events, command };
}

async function exchange() {
  const { id, device, online, events, command } = await pair("QEMU PetKit Solo", "solo.qemu-ram.yaml");
  await new Promise((resolve) => proxy.listen(18883, "127.0.0.1", resolve));

  powerOn();
  const first = await online("device online with description, state, and a set clock");
  assert.equal(first.description.model, "Fresh Element Solo");
  assert.equal(first.description.capabilities.feeder.step_g, 5);
  assert.equal(first.state.feeder.limits, null);
  step("description and state: OK");

  assert.equal((await api("PUT", `/v1/devices/${id}/pets`, { pet_ids: ["pet_qemuExample"] })).status, 200);
  const unset = await command("feeder.feed", { amount_g: 10 });
  assert.equal(unset.reason, "limits_unset");
  assert.equal((await command("feeder.set_limits", { portion_max_g: 40, daily_max_g: 120 })).status, "done");
  const fed = await command("feeder.feed", { amount_g: 20 });
  assert.equal(fed.status, "done", JSON.stringify(fed));
  assert.equal(fed.dispensed_g, 20);
  const over = await command("feeder.feed", { amount_g: 50 });
  assert.equal(over.status, "rejected");
  assert.equal(over.reason, "portion_limit");
  await waitFor(
    async () => (await events()).some((e) => e.type === "feeder.dispensed" && e.data.source === "command"),
    "dispense event stored",
  );
  const care = await api("GET", `/v1/devices/${id}/care-events`);
  assert.equal(care.data.care_events.length, 1, "one signed care event");
  step("command, refusal above the limit, signed care event: OK");

  // The next minute that leaves time to store the schedule and cut the link.
  const due = Math.ceil((Date.now() + 20_000) / 60_000) * 60_000;
  const schedule = {
    timezone: "UTC0",
    entries: [{ entry_id: "qemu", time: new Date(due).toISOString().slice(11, 16), amount_g: 10 }],
  };
  assert.equal((await command("feeder.set_schedule", schedule)).status, "done");
  await waitFor(async () => (await device()).state.events_pending === 0, "queue empty before the cut");
  const before = (await events()).length;

  step(`network cut until after the scheduled portion at ${schedule.entries[0].time} UTC`);
  cutLink();
  await waitFor(async () => (await device()).availability === "offline", "broker reports the device offline");
  await sleep(due + 20_000 - Date.now());
  assert.equal((await events()).length, before, "nothing arrives while the link is cut");
  linkUp = true;

  const delivered = await waitFor(async () => {
    const list = await events();
    return list.some((e) => e.type === "feeder.food_low") && list;
  }, "events from the outage delivered");
  const scheduled = delivered.filter((e) => e.type === "feeder.dispensed" && e.data.source === "schedule");
  assert.equal(scheduled.length, 1, "the scheduled portion is delivered once");
  assert.equal(scheduled[0].data.amount_g, 10);
  assert.ok(Math.abs(Date.parse(scheduled[0].occurred_at) - due) < 15_000, "it ran on time, without the network");
  assert.deepEqual(delivered.map((e) => e.seq), delivered.map((_, i) => i + 1), "no event is missing or doubled");
  const after = await waitFor(async () => {
    const d = await device();
    return d.availability === "online" && d.state.events_pending === 0 && d;
  }, "queue empty after the outage");
  assert.equal(after.state.events_dropped, 0);
  assert.equal(after.state.feeder.food, "low", "the hopper ran empty during the scheduled portion");
  assert.equal(after.state.feeder.used_g, 30);
  step("schedule without the network, delivery afterwards: OK");

  assert.equal((await command("feeder.feed", { amount_g: 5 })).status, "done", "commands work after reconnecting");
  await powerOff();
}

// Flash storage as on a real device. One save takes most of a minute in QEMU.
async function powerCycle() {
  const { device, online, command } = await pair("QEMU PetKit Solo, flash", "solo.qemu.yaml");
  powerOn();
  await online("device with flash storage online");
  const limits = { portion_max_g: 40, daily_max_g: 120 };
  assert.equal((await command("feeder.set_limits", limits, 240_000)).status, "done");
  // The state with no event pending is published after it is saved.
  await waitFor(async () => {
    const { state } = await device();
    return state.feeder.limits && state.events_pending === 0;
  }, "limits and the acknowledged event saved", 240_000);
  await powerOff();
  await waitFor(async () => (await device()).availability === "offline", "offline after power off", 120_000);
  powerOn();
  const again = await online("device back after a power cycle");
  assert.deepEqual(again.state.feeder.limits, limits);
  assert.equal(again.state.events_pending, 0);
  step("limits and the queue position survive a power cycle: OK");
}

try {
  rmSync(serialLog, { force: true });
  await exchange();
  await powerCycle();
  console.log("QEMU end-to-end test: OK");
} catch (error) {
  console.error(error);
  if (existsSync(serialLog)) console.error(`--- serial log ---\n${readFileSync(serialLog, "utf8").slice(-20_000)}`);
  process.exitCode = 1;
} finally {
  await powerOff();
  proxy.close();
  for (const socket of sockets) socket.destroy();
  // It holds the keys of the test device.
  rmSync(path.join(work, "secrets.yaml"), { force: true });
  rmSync(flash, { force: true });
}
