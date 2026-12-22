import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ValidateFunction } from "ajv";

export interface DeviceSchemaValidators {
  description: ValidateFunction;
  state: ValidateFunction;
  event: ValidateFunction;
  eventAck: ValidateFunction;
  command: ValidateFunction;
  reply: ValidateFunction;
  careEvent: ValidateFunction;
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

export function loadDeviceSchemas(schemasRootDir: string): DeviceSchemaValidators {
  const AjvCtor = Ajv2020 as unknown as new (opts: Record<string, unknown>) => {
    addSchema(schema: Record<string, unknown>): void;
    getSchema(id: string): ValidateFunction | undefined;
  };
  const addFormatsFn = addFormats as unknown as (ajv: unknown) => void;

  const ajv = new AjvCtor({ allErrors: true, strict: true, strictRequired: false });
  addFormatsFn(ajv);

  const devicesDir = path.join(schemasRootDir, "planned", "devices");
  const files = [
    path.join(devicesDir, "common.schema.json"),
    path.join(devicesDir, "description.schema.json"),
    path.join(devicesDir, "state.schema.json"),
    path.join(devicesDir, "event.schema.json"),
    path.join(devicesDir, "event-ack.schema.json"),
    path.join(devicesDir, "command.schema.json"),
    path.join(devicesDir, "reply.schema.json"),
    path.join(schemasRootDir, "planned", "care-event.schema.json"),
  ];

  const ids = new Map<string, string>();
  for (const file of files) {
    const schema = readJson(file);
    const id = schema.$id as string;
    if (!id) throw new Error(`Schema ${file} has no $id`);
    ajv.addSchema(schema);
    ids.set(path.basename(file), id);
  }

  const get = (name: string): ValidateFunction => {
    const fn = ajv.getSchema(ids.get(name)!);
    if (!fn) throw new Error(`Failed to compile schema ${name}`);
    return fn;
  };

  return {
    description: get("description.schema.json"),
    state: get("state.schema.json"),
    event: get("event.schema.json"),
    eventAck: get("event-ack.schema.json"),
    command: get("command.schema.json"),
    reply: get("reply.schema.json"),
    careEvent: get("care-event.schema.json"),
  };
}
