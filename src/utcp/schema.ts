import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import type { JsonSchema } from "./manifest.js";

const MAX_DEPTH = 6;

export interface SchemaOptions {
  /** How binary (file) inputs are passed: server path (local) or { fileName, contentBase64 } (inline) */
  fileAccess?: "local" | "inline";
}

/** Schema of a file passed by content (fileAccess inline). */
export function inlineFileSchema(description?: string): ZodTypeAny {
  return z.object({
    fileName: z.string().describe("File name, e.g. export.zip"),
    contentBase64: z.string().describe("File content, base64 encoded"),
  }).describe(`File content${description ? ` (${description})` : ""}`);
}

function describe<T extends ZodTypeAny>(type: T, schema: JsonSchema): T {
  return schema.description ? (type.describe(schema.description) as T) : type;
}

/**
 * Convert the (simple) JSON Schemas used in the UTCP manifest to zod, as required by McpServer.tool().
 * Unknown or complex constructs degrade to z.any() so that the server never rejects input the
 * Simplifier API would accept. Objects allow additional properties.
 */
export function jsonSchemaToZod(schema: JsonSchema | undefined, depth = 0, options: SchemaOptions = {}): ZodTypeAny {
  if (!schema || depth > MAX_DEPTH) return z.any();
  const type = Array.isArray(schema.type) ? schema.type.find(t => t !== "null") : schema.type;

  if (schema.format === "binary") {
    return options.fileAccess === "inline"
      ? inlineFileSchema(schema.description)
      : z.string().describe(`Local file path to upload${schema.description ? ` (${schema.description})` : ""}`);
  }
  if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(v => typeof v === "string")) {
    return describe(z.enum(schema.enum as [string, ...string[]]), schema);
  }
  switch (type) {
    case "string":
      return describe(z.string(), schema);
    case "integer":
      return describe(z.number().int(), schema);
    case "number":
      return describe(z.number(), schema);
    case "boolean":
      return describe(z.boolean(), schema);
    case "array":
      return describe(z.array(jsonSchemaToZod(schema.items, depth + 1, options)), schema);
    case "object": {
      if (!schema.properties || Object.keys(schema.properties).length === 0) {
        return describe(z.record(z.any()), schema);
      }
      return describe(z.object(jsonSchemaToZodShape(schema, depth + 1, options)).passthrough(), schema);
    }
    default:
      return describe(z.any(), schema);
  }
}

/** Top-level object schema -> ZodRawShape (properties not listed in `required` become optional). */
export function jsonSchemaToZodShape(schema: JsonSchema, depth = 0, options: SchemaOptions = {}): ZodRawShape {
  const required = new Set(schema.required ?? []);
  const shape: ZodRawShape = {};
  for (const [name, propertySchema] of Object.entries(schema.properties ?? {})) {
    const type = jsonSchemaToZod(propertySchema, depth, options);
    shape[name] = required.has(name) ? type : type.optional();
  }
  return shape;
}
