/**
 * One error type for everything a caller can provoke.
 *
 * An access rule that refuses, a field that fails validation and an
 * allocation that found fewer clients than it was asked for all end up in the
 * same HTTP response builder, so they all carry the status and a
 * machine-readable code instead of leaving the transport layer to guess from
 * the message. Same contract as `CmsError` in Heyo CMS: the panel branches on
 * `code`, never on prose.
 */
export class CrmError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  /**
   * Response headers the error carries.
   *
   * Not in Heyo CMS. A 429 is only usable with `Retry-After`, and the
   * header belongs to the error that knows the number — not to the HTTP
   * layer, which would otherwise have to parse it back out of `details`.
   */
  readonly headers?: Record<string, string>;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      details?: unknown;
      headers?: Record<string, string>;
      /**
       * The error this one replaces, for the operator's log.
       *
       * `details` is part of the response and `cause` never is: when a driver
       * fails, the caller gets a sentence and a code while the original stack
       * stays where somebody debugging can reach it.
       */
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CrmError";
    this.status = options.status ?? 400;
    this.code = options.code ?? "crm_error";
    if (options.details !== undefined) this.details = options.details;
    if (options.headers !== undefined) this.headers = options.headers;
  }

  static notFound(message = "Not found"): CrmError {
    return new CrmError(message, { status: 404, code: "not_found" });
  }

  static forbidden(message = "Forbidden"): CrmError {
    return new CrmError(message, { status: 403, code: "forbidden" });
  }

  static unauthorized(message = "Unauthorized"): CrmError {
    return new CrmError(message, { status: 401, code: "unauthorized" });
  }

  static conflict(message: string, details?: unknown): CrmError {
    return new CrmError(message, {
      status: 409,
      code: "conflict",
      ...(details === undefined ? {} : { details }),
    });
  }

  static validation(message: string, details?: unknown): CrmError {
    return new CrmError(message, {
      status: 422,
      code: "validation_failed",
      ...(details === undefined ? {} : { details }),
    });
  }

  /** Too many attempts; `retryAfter` is in seconds and becomes the header. */
  static rateLimited(message: string, retryAfter: number): CrmError {
    const seconds = Math.max(1, Math.ceil(retryAfter));
    return new CrmError(message, {
      status: 429,
      code: "rate_limited",
      details: { retryAfter: seconds },
      headers: { "retry-after": String(seconds) },
    });
  }
}

/**
 * A mistake in the configuration, not in a request.
 *
 * Thrown while `heyoCrm()` is still building, so it must read like a compiler
 * diagnostic: what is wrong, where, and what to write instead.
 */
export class CrmConfigError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(path ? `${path}: ${message}` : message);
    this.name = "CrmConfigError";
    this.path = path;
  }
}
