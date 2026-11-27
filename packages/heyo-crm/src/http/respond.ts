import { CrmError } from "../errors";
import type { JsonObject } from "../types/json";

/**
 * Every response the handler produces, in one place.
 *
 * The shape matters more than it looks: a client written against this has to
 * be able to tell "the pool changed" from "the client is not there" from
 * "your filter is nonsense" without parsing prose, which is why errors carry
 * `code`. Ported from Heyo CMS; the panel's `ApiError` is the other half.
 */

const jsonContentType = "application/json; charset=utf-8";

export function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body ?? null), {
    status,
    headers: { "content-type": jsonContentType, ...headers },
  });
}

export function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export function noContent(headers?: Record<string, string>): Response {
  return new Response(null, { status: 204, ...(headers ? { headers } : {}) });
}

/**
 * The one error shape.
 *
 * A `CrmError` already carries the status and the code — a refused access
 * rule, a failed validation and a short allocation all arrive here as one
 * type — so this function never has to guess. Anything else is a bug in the
 * engine and is reported as a 500 whose message is not forwarded: a driver
 * exception can carry a statement with somebody's email in it.
 */
export function errorResponse(error: unknown): Response {
  if (error instanceof CrmError) {
    const body: JsonObject = {
      error: {
        message: error.message,
        code: error.code,
        status: error.status,
      },
    };
    if (error.details !== undefined) {
      (body.error as JsonObject).details = error.details as never;
    }
    return json(body, error.status, error.headers);
  }

  // Logged rather than swallowed: the operator needs the stack, the caller
  // must not have it.
  console.error("[heyo-crm] unhandled error while serving a request", error);
  return json(
    {
      error: {
        message: "Internal server error.",
        code: "internal_error",
        status: 500,
      },
    },
    500,
  );
}

/**
 * The JSON body of a request.
 *
 * An empty body reads as `{}` because `PATCH /clients/:id` with nothing to
 * say is a legal, if pointless, request — and answering it with a parse
 * error would be a worse description of what happened.
 */
export async function readJson(request: Request): Promise<unknown> {
  const raw = await request.text();
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new CrmError("The request body is not valid JSON.", {
      status: 400,
      code: "invalid_body",
    });
  }
}

/** The body as an object, which is what every write route wants. */
export async function readJsonObject(request: Request): Promise<JsonObject> {
  const parsed = await readJson(request);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CrmError("The request body has to be a JSON object.", {
      status: 400,
      code: "invalid_body",
    });
  }
  return parsed as JsonObject;
}

/** `data` out of a write body, refusing the shapes that cannot be a patch. */
export function requireData(body: JsonObject, key = "data"): JsonObject {
  const value = body[key];
  if (value === undefined) {
    throw CrmError.validation(`The request body needs a "${key}" object.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw CrmError.validation(`"${key}" has to be a JSON object.`);
  }
  return value as JsonObject;
}

export function requireString(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw CrmError.validation(`"${key}" is required.`);
  }
  return value;
}

export function optionalString(body: JsonObject, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw CrmError.validation(`"${key}" has to be a string.`);
  }
  return value;
}

export function optionalStringArray(body: JsonObject, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  const strings = Array.isArray(value) && value.every((entry) => typeof entry === "string");
  if (!strings) {
    throw CrmError.validation(`"${key}" has to be an array of strings.`);
  }
  return value as string[];
}
