/**
 * Everything the panel knows about talking to the CRM.
 *
 * `fetch` plus two conventions the handler already guarantees — the error
 * envelope and the session cookie — and nothing else. Ported from the Heyo
 * CMS panel; the panel branches on `ApiError.code`, never on a message.
 */

export interface PanelMount {
  basePath: string;
  panelPath: string;
  title: string;
}

/**
 * Where the shell said we are.
 *
 * Written into the page by `createAdminAssets`, because the bundle is static
 * and the mount point is configuration. The fallback is the documented
 * default, which keeps a hand-assembled page from failing silently.
 */
export const mount: PanelMount = readMount();

function readMount(): PanelMount {
  const element = document.getElementById("heyo-crm-panel");
  const fallback: PanelMount = {
    basePath: "/api/heyo-crm",
    panelPath: "/api/heyo-crm/admin",
    title: "Heyo CRM",
  };
  if (!element?.textContent) return fallback;
  try {
    const parsed = JSON.parse(element.textContent) as Partial<PanelMount>;
    return {
      basePath: safePath(parsed.basePath, fallback.basePath),
      panelPath: safePath(parsed.panelPath, fallback.panelPath),
      title: typeof parsed.title === "string" ? parsed.title : fallback.title,
    };
  } catch {
    return fallback;
  }
}

/**
 * The mount JSON is written by the server from the configuration, but the
 * panel still refuses anything that is not a plain absolute path: a value
 * that could carry a scheme (`javascript:`), an authority (`//evil`) or a
 * backslash never reaches `location.href` or an `href` attribute.
 */
function safePath(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (!value.startsWith("/")) return fallback;
  if (value.startsWith("//") || value.includes("\\")) return fallback;
  return value;
}

/**
 * The server's error, rethrown as itself.
 *
 * `code` is the contract — `validation_failed`, `forbidden`, `not_found` —
 * and the panel branches on it rather than on a message, so a reworded error
 * never changes behaviour.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /**
   * What the server attached: `{ fields: { email: "is already used" } }` on
   * a refused save, `{ revision }` on a schema conflict. Read by code, so a
   * form can put the sentence under the control it is about.
   */
  readonly details: unknown;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** `details.fields`, when the server named the fields at fault. */
  get fields(): Record<string, string> {
    const fields = (this.details as { fields?: unknown } | null)?.fields;
    if (typeof fields !== "object" || fields === null) return {};
    return Object.fromEntries(
      Object.entries(fields as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
    );
  }
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  /** Multipart upload; set instead of `body`. */
  form?: FormData;
  signal?: AbortSignal;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const response = await fetch(url(path, options.query), {
    method,
    // The session is an HttpOnly cookie scoped to `basePath`; the panel is
    // served from the same origin by construction, so there is nothing to
    // configure and nothing to store in `localStorage`.
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      // Labels the operation in the audit log as `admin` rather than
      // `rest`. It grants nothing.
      "x-heyo-crm-client": "admin",
      ...(options.form || options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.form
      ? { body: options.form }
      : options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (response.status === 204) return null as T;

  const text = await response.text();
  const payload = text.length > 0 ? safeJson(text) : null;

  if (!response.ok) {
    const error = (
      payload as { error?: { message?: string; code?: string; details?: unknown } } | null
    )?.error;
    throw new ApiError(
      error?.message ?? `${method} ${path} failed with ${response.status}.`,
      response.status,
      error?.code ?? "request_failed",
      error?.details,
    );
  }

  return payload as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** An absolute URL under `basePath`, with undefined parameters dropped. */
function url(path: string, query?: RequestOptions["query"]): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const suffix = search.size > 0 ? `?${search.toString()}` : "";
  return `${mount.basePath}${path.startsWith("/") ? path : `/${path}`}${suffix}`;
}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>("GET", path, options),
  post: <T>(path: string, options?: RequestOptions) => request<T>("POST", path, options),
  patch: <T>(path: string, options?: RequestOptions) => request<T>("PATCH", path, options),
  put: <T>(path: string, options?: RequestOptions) => request<T>("PUT", path, options),
  delete: <T>(path: string, options?: RequestOptions) => request<T>("DELETE", path, options),
  url,
};
