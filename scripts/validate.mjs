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

const examples = new Map([
  ["search.schema.json", "search.json"],
  ["get-provider.schema.json", "get-provider.json"],
  ["get-availability.schema.json", "get-availability.json"],
  ["send-request.schema.json", "send-request.json"],
  ["planned/discovery.schema.json", "planned/aipet.json"],
  ["planned/aipap-offer.schema.json", "planned/offer.json"],
  ["planned/aipap-booking.schema.json", "planned/booking.json"],
  ["planned/care-event.schema.json", "planned/event.json"],
  ["planned/erasure-receipt.schema.json", "planned/erase-receipt.json"],
]);

const actualExamples = await listJsonFiles(exampleDir);
const expectedExamples = [...examples.values()].sort();
if (JSON.stringify(actualExamples) !== JSON.stringify(expectedExamples)) {
  throw new Error(`Expected examples ${expectedExamples.join(", ")}; found ${actualExamples.join(", ")}`);
}

for (const [schemaFile, exampleFile] of examples) {
  const schema = schemas.get(schemaFile);
  const example = await readJson(path.join(exampleDir, exampleFile));
  const validate = ajv.getSchema(schema.$id);
  if (!validate(example)) {
    throw new Error(`${exampleFile} failed ${schemaFile}: ${ajv.errorsText(validate.errors)}`);
  }
}

console.log(`Validated ${schemas.size} schemas and ${examples.size} examples.`);
