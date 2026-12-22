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

const MINOR_VERSION_SCHEMA = {
  type: "string",
  pattern: "^0\\.[0-9]+$",
};

/**
 * Produces a receiver-side copy of a published device schema per docs/DEVICES.md §4:
 * receivers of description, state, event, and reply MUST accept unknown fields and
 * newer 0.x minor versions without stalling. Published schemas stay untouched.
 */
function relaxForReceiver(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => relaxForReceiver(item));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const obj = node as Record<string, unknown>;
  if (obj.$ref === "common.schema.json#/$defs/version") {
    return { ...MINOR_VERSION_SCHEMA };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "additionalProperties" && value === false) {
      continue;
    }
    out[key] = relaxForReceiver(value);
  }
  return out;
}

function relaxEventSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const relaxed = relaxForReceiver(schema) as Record<string, unknown>;
  const props = relaxed.properties as Record<string, unknown> | undefined;
  if (props && props.type) {
    props.type = { type: "string", minLength: 1 };
  }
  // Keep known-type `allOf` checks for 0.2 types intact while allowing unknown types
  // and extra fields inside known types (additionalProperties already removed above).
  // However, a newer 0.x minor version might also widen a known event's fields, so
  // keep envelope validation guaranteed (aipap_version 0.x, device_id, seq, occurred_at, type, data).
  return relaxed;
}

export function loadDeviceSchemas(schemasRootDir: string): DeviceSchemaValidators {
  const AjvCtor = Ajv2020 as unknown as new (opts: Record<string, unknown>) => {
    addSchema(schema: Record<string, unknown>): void;
    compile(schema: Record<string, unknown>): ValidateFunction;
    getSchema(id: string): ValidateFunction | undefined;
  };
  const addFormatsFn = addFormats as unknown as (ajv: unknown) => void;

  // Strict AJV instance for published schemas (commands, eventAck, careEvent).
  const strictAjv = new AjvCtor({ allErrors: true, strict: true, strictRequired: false });
  addFormatsFn(strictAjv);

  // Separate AJV instance for relaxed receiver copies (description, state, event, reply).
  const receiverAjv = new AjvCtor({ allErrors: true, strict: true, strictRequired: false });
  addFormatsFn(receiverAjv);

  const devicesDir = path.join(schemasRootDir, "planned", "devices");
  const commonSchema = readJson(path.join(devicesDir, "common.schema.json"));
  const careEventSchema = readJson(path.join(schemasRootDir, "planned", "care-event.schema.json"));
  strictAjv.addSchema(commonSchema);
  strictAjv.addSchema(careEventSchema);
  receiverAjv.addSchema(relaxForReceiver(commonSchema) as Record<string, unknown>);

  const compileStrict = (name: string): ValidateFunction => {
    const schema = readJson(path.join(devicesDir, name));
    const id = schema.$id as string;
    if (!id) throw new Error(`Schema ${name} has no $id`);
    strictAjv.addSchema(schema);
    const fn = strictAjv.getSchema(id);
    if (!fn) throw new Error(`Failed to compile strict schema ${name}`);
    return fn;
  };

  const compileReceiver = (name: string, isEvent = false): ValidateFunction => {
    const schema = readJson(path.join(devicesDir, name));
    const relaxed = isEvent ? relaxEventSchema(schema) : (relaxForReceiver(schema) as Record<string, unknown>);
    return receiverAjv.compile(relaxed);
  };

  const careEvent = strictAjv.getSchema(careEventSchema.$id as string);
  if (!careEvent) throw new Error("Failed to compile care-event.schema.json");

  return {
    description: compileReceiver("description.schema.json"),
    state: compileReceiver("state.schema.json"),
    event: compileReceiver("event.schema.json", true),
    eventAck: compileStrict("event-ack.schema.json"),
    command: compileStrict("command.schema.json"),
    reply: compileReceiver("reply.schema.json"),
    careEvent,
  };
}
