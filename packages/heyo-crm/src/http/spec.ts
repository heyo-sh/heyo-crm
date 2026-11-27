import type { JsonObject } from "../types/json";

/**
 * The small vocabulary the route modules use to document themselves.
 *
 * Keeping it here rather than inline is not tidiness: a response envelope
 * described slightly differently on forty endpoints produces a generated
 * document nobody can code-generate a client from.
 */

export function ref(schema: string): JsonObject {
  return { $ref: `#/components/schemas/${schema}` };
}

export function pathParam(name: string, description: string): JsonObject {
  return {
    name,
    in: "path",
    required: true,
    description,
    schema: { type: "string" },
  };
}

export function queryParam(
  name: string,
  type: "string" | "integer" | "boolean",
  description: string,
  extra: JsonObject = {},
): JsonObject {
  return {
    name,
    in: "query",
    required: false,
    description,
    schema: { type, ...extra },
  };
}

export function jsonBody(schema: JsonObject, required = true): JsonObject {
  return {
    required,
    content: { "application/json": { schema } },
  };
}

export function okJson(schema: JsonObject, description: string): JsonObject {
  return {
    description,
    content: { "application/json": { schema } },
  };
}

/** The responses every write shares. */
export function writeResponses(schema: JsonObject, description: string, status = 200): JsonObject {
  return {
    [String(status)]: okJson(schema, description),
    "403": okJson(ref("Error"), "Access control refused the operation."),
    "409": okJson(
      ref("Error"),
      "`conflict`: a unique value belongs to another row; `details.fields` names the field.",
    ),
    "422": okJson(ref("Error"), "Validation failed."),
  };
}

export function readResponses(schema: JsonObject, description: string): JsonObject {
  return {
    "200": okJson(schema, description),
    "404": okJson(ref("Error"), "No such row, or none the caller may see."),
  };
}
