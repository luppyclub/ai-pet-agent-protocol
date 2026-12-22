import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemaDir = path.join(root, "schemas");
const exampleDir = path.join(root, "examples");

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function listJsonFiles(directory) {
  return (await readdir(directory, { recursive: true }))
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.split(path.sep).join("/"))
    .sort();
}

const schemaFiles = (await listJsonFiles(schemaDir)).filter((file) => file.endsWith(".schema.json"));
const schemas = new Map();

for (const file of schemaFiles) {
  const schema = await readJson(path.join(schemaDir, file));
  if (!schema.$id) throw new Error(`${file} has no $id`);
  schemas.set(file, schema);
}

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);
for (const schema of schemas.values()) ajv.addSchema(schema);

for (const [file, schema] of schemas) {
  if (!ajv.getSchema(schema.$id)) throw new Error(`${file} did not compile`);
}

// [example, schema]
const examples = [
  ["search.json", "search.schema.json"],
  ["get-provider.json", "get-provider.schema.json"],
  ["get-availability.json", "get-availability.schema.json"],
  ["send-request.json", "send-request.schema.json"],
  ["planned/aipet.json", "planned/discovery.schema.json"],
  ["planned/offer.json", "planned/aipap-offer.schema.json"],
  ["planned/booking.json", "planned/aipap-booking.schema.json"],
  ["planned/event.json", "planned/care-event.schema.json"],
  ["planned/erase-receipt.json", "planned/erasure-receipt.schema.json"],
  ["planned/devices/description.json", "planned/devices/description.schema.json"],
  ["planned/devices/description-multi.json", "planned/devices/description.schema.json"],
  ["planned/devices/state.json", "planned/devices/state.schema.json"],
  ["planned/devices/state-multi.json", "planned/devices/state.schema.json"],
  ["planned/devices/event-dispensed.json", "planned/devices/event.schema.json"],
  ["planned/devices/event-skipped.json", "planned/devices/event.schema.json"],
  ["planned/devices/event-ack.json", "planned/devices/event-ack.schema.json"],
  ["planned/devices/command-feed.json", "planned/devices/command.schema.json"],
  ["planned/devices/command-feed-assistant.json", "planned/devices/command.schema.json"],
  ["planned/devices/command-feed-helper.json", "planned/devices/command.schema.json"],
  ["planned/devices/command-set-limits.json", "planned/devices/command.schema.json"],
  ["planned/devices/command-set-schedule.json", "planned/devices/command.schema.json"],
  ["planned/devices/reply-done.json", "planned/devices/reply.schema.json"],
  ["planned/devices/reply-rejected.json", "planned/devices/reply.schema.json"],
  ["planned/devices/care-event-feeding.json", "planned/care-event.schema.json"],
];

// Device commands that MUST be refused. `error` = the schema rejects it.
// `reason` = the schema accepts it and the device rules in docs/DEVICES.md reject it.
const invalidCommands = new Map([
  ["feed-zero-grams.json", { error: ["minimum", "/params/amount_g"] }],
  ["command-without-expiry.json", { error: ["required", "", "expires_at"] }],
  ["assistant-set-limits.json", { error: ["const", "/type"] }],
  ["assistant-without-confirmation.json", { error: ["required", "", "confirmed_by"] }],
  ["helper-without-grant.json", { error: ["required", "/actor", "grant_id"] }],
  ["feed-over-portion.json", { reason: "portion_limit" }],
  ["feed-over-daily.json", { reason: "daily_limit" }],
  ["feed-expired.json", { reason: "expired" }],
]);

const invalidPrefix = "planned/devices/invalid/";
const actualExamples = await listJsonFiles(exampleDir);
const expectedExamples = [
  ...examples.map(([file]) => file),
  ...[...invalidCommands.keys()].map((file) => invalidPrefix + file),
].sort();
if (JSON.stringify(actualExamples) !== JSON.stringify(expectedExamples)) {
  throw new Error(`Expected examples ${expectedExamples.join(", ")}; found ${actualExamples.join(", ")}`);
}

function validator(schemaFile) {
  return ajv.getSchema(schemas.get(schemaFile).$id);
}

for (const [exampleFile, schemaFile] of examples) {
  const validate = validator(schemaFile);
  if (!validate(await readJson(path.join(exampleDir, exampleFile)))) {
    throw new Error(`${exampleFile} failed ${schemaFile}: ${ajv.errorsText(validate.errors)}`);
  }
}

// The part of the device rules that JSON Schema cannot express, for feeder.feed only.
const device = await readJson(path.join(exampleDir, "planned/devices/description.json"));
const state = await readJson(path.join(exampleDir, "planned/devices/state.json"));
const deviceNow = Date.parse("2026-12-22T09:00:05Z");

function refusalReason(command) {
  const { step_g: step } = device.capabilities.feeder;
  const { limits, used_g: used } = state.feeder;
  const { amount_g: amount } = command.params;
  const expires = Date.parse(command.expires_at);
  if (deviceNow >= expires) return "expired";
  if (expires - deviceNow > 600_000) return "expiry_too_far";
  if (amount > limits.portion_max_g) return "portion_limit";
  const rounded = amount - (amount % step);
  if (rounded === 0) return "below_step";
  if (used + rounded > limits.daily_max_g) return "daily_limit";
  return null;
}

for (const file of ["command-feed.json", "command-feed-assistant.json", "command-feed-helper.json"]) {
  const reason = refusalReason(await readJson(path.join(exampleDir, "planned/devices", file)));
  if (reason) throw new Error(`${file} should be accepted by the device rules, got ${reason}`);
}

const validateCommand = validator("planned/devices/command.schema.json");
for (const [file, expected] of invalidCommands) {
  const command = await readJson(path.join(exampleDir, invalidPrefix, file));
  const valid = validateCommand(command);
  if (expected.error) {
    const [keyword, instancePath, missing] = expected.error;
    const matched = validateCommand.errors?.some(
      (e) => e.keyword === keyword && e.instancePath === instancePath && e.params.missingProperty === missing,
    );
    if (valid || !matched) throw new Error(`${file} was not rejected by "${keyword}" at "${instancePath}"`);
  } else {
    if (!valid) throw new Error(`${file} should pass the schema: ${ajv.errorsText(validateCommand.errors)}`);
    const reason = refusalReason(command);
    if (reason !== expected.reason) throw new Error(`${file}: expected ${expected.reason}, got ${reason}`);
  }
}

console.log(
  `Validated ${schemas.size} schemas and ${examples.length} examples; ${invalidCommands.size} invalid commands rejected.`,
);
