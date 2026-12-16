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

const schemaFiles = (await readdir(schemaDir)).filter((file) => file.endsWith(".schema.json")).sort();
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

const operationExamples = new Map([
  ["search.schema.json", "search.json"],
  ["get-provider.schema.json", "get-provider.json"],
  ["get-availability.schema.json", "get-availability.json"],
  ["send-request.schema.json", "send-request.json"],
]);

const actualExamples = (await readdir(exampleDir)).filter((file) => file.endsWith(".json")).sort();
const expectedExamples = [...operationExamples.values()].sort();
if (JSON.stringify(actualExamples) !== JSON.stringify(expectedExamples)) {
  throw new Error(`Expected examples ${expectedExamples.join(", ")}; found ${actualExamples.join(", ")}`);
}

for (const [schemaFile, exampleFile] of operationExamples) {
  const schema = schemas.get(schemaFile);
  const example = await readJson(path.join(exampleDir, exampleFile));
  const validate = ajv.getSchema(schema.$id);
  if (!validate(example)) {
    throw new Error(`${exampleFile} failed ${schemaFile}: ${ajv.errorsText(validate.errors)}`);
  }
}

console.log(`Validated ${schemas.size} schemas and ${operationExamples.size} operation examples.`);
