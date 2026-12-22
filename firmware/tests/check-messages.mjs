// Validates device messages against the schemas of the device profile.
// Input: JSON lines {"topic": "state", "payload": {...}}.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const schemaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../schemas/planned/devices");
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);
const ids = new Map();
for (const file of await readdir(schemaDir)) {
  const schema = JSON.parse(await readFile(path.join(schemaDir, file), "utf8"));
  ajv.addSchema(schema);
  ids.set(file.replace(".schema.json", ""), schema.$id);
}

const lines = (await readFile(process.argv[2], "utf8")).split("\n").filter(Boolean);
const counts = {};
for (const line of lines) {
  const { topic, payload } = JSON.parse(line);
  const id = ids.get(topic);
  if (!id) throw new Error(`No schema for topic ${topic}`);
  const validate = ajv.getSchema(id);
  if (!validate(payload)) {
    throw new Error(`${topic} message does not match its schema: ${ajv.errorsText(validate.errors)}\n${line}`);
  }
  counts[topic] = (counts[topic] ?? 0) + 1;
}

const missing = ["description", "state", "event", "reply"].filter((topic) => !counts[topic]);
if (missing.length) throw new Error(`No ${missing.join(", ")} messages to check`);
console.log(`Device messages match the schemas: ${JSON.stringify(counts)}`);
