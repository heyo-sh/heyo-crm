/**
 * JSON is the storage format for every flexible value in the product: a
 * record's data, an outbox payload, a webhook body. D1 stores it as `TEXT`.
 * Typing it explicitly keeps `unknown` out of the public contracts without
 * pretending the engine understands richer values than it stores.
 */
export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}
