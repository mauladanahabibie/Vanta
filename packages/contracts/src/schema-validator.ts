import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { JsonSchemaObject, ToolSchemaEntry, ValidationResult } from "./types.js";

const SCHEMA_SUFFIX = ".schema.json";

function resolveSchemasDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../schemas");
}

function readJsonSchema(filePath: string): JsonSchemaObject {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as JsonSchemaObject;
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (!errors || errors.length === 0) {
    return ["Schema validation failed"];
  }
  return errors.map((err) => {
    const loc = err.instancePath ? err.instancePath : "/";
    const detail = err.params ? JSON.stringify(err.params) : "";
    return `${loc} ${err.message ?? "invalid"} ${detail}`.trim();
  });
}

function runValidator(validate: ValidateFunction, payload: unknown): ValidationResult {
  const valid = validate(payload);
  if (valid) {
    return { valid: true, errors: [] };
  }
  return { valid: false, errors: formatAjvErrors(validate.errors) };
}

class ContractSchemaRegistry {
  private readonly ajv: Ajv2020;
  private readonly toolEntries: ToolSchemaEntry[] = [];
  private readonly toolValidators = new Map<string, ValidateFunction>();
  private readonly capabilitiesValidator: ValidateFunction;
  private readonly eventEnvelopeValidator: ValidateFunction;

  constructor(schemasDir: string) {
    // Compile directly against Draft 2020-12 so schemas on disk remain the single source of truth.
    this.ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormatsModule.default(this.ajv);

    const toolsDir = path.join(schemasDir, "tools");
    const toolFiles = fs
      .readdirSync(toolsDir)
      .filter((name) => name.endsWith(SCHEMA_SUFFIX))
      .sort();

    for (const fileName of toolFiles) {
      const toolName = fileName.slice(0, -SCHEMA_SUFFIX.length);
      const schema = readJsonSchema(path.join(toolsDir, fileName));
      const validate = this.ajv.compile(schema);
      this.toolEntries.push({ name: toolName, schema });
      this.toolValidators.set(toolName, validate);
    }

    const capabilitiesSchema = readJsonSchema(
      path.join(schemasDir, "runtime", "capabilities.schema.json")
    );
    this.capabilitiesValidator = this.ajv.compile(capabilitiesSchema);

    const wsEventSchema = readJsonSchema(
      path.join(schemasDir, "events", "ws-event.schema.json")
    );
    this.eventEnvelopeValidator = this.ajv.compile(wsEventSchema);
  }

  listTools(): ToolSchemaEntry[] {
    return this.toolEntries;
  }

  validateTool(toolName: string, args: unknown): ValidationResult {
    const validate = this.toolValidators.get(toolName);
    if (!validate) {
      return { valid: false, errors: [`Unknown tool: ${toolName}`] };
    }
    return runValidator(validate, args);
  }

  validateCapabilities(caps: unknown): ValidationResult {
    return runValidator(this.capabilitiesValidator, caps);
  }

  validateEventEnvelope(event: unknown): ValidationResult {
    return runValidator(this.eventEnvelopeValidator, event);
  }
}

const defaultRegistry = new ContractSchemaRegistry(resolveSchemasDir());

export function listToolSchemas(): ToolSchemaEntry[] {
  return defaultRegistry.listTools();
}

export function validateToolArgs(toolName: string, args: unknown): ValidationResult {
  return defaultRegistry.validateTool(toolName, args);
}

export function validateCapabilities(caps: unknown): ValidationResult {
  return defaultRegistry.validateCapabilities(caps);
}

export function validateEventEnvelope(event: unknown): ValidationResult {
  return defaultRegistry.validateEventEnvelope(event);
}
