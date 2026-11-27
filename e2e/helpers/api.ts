import type { APIRequestContext, APIResponse } from "@playwright/test";

/** The mount every generated project uses. */
export const basePath = "/api/heyo-crm";
export const panelPath = `${basePath}/admin`;

export interface Answer<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
  text: string;
}

/**
 * JSON over Playwright's request context, with the conventions the panel's
 * own `lib/api.ts` has: a body is JSON, an error is `{ error: { code,
 * message } }`, 204 is empty. The session travels in the context's cookies
 * (a browser state) or in `Authorization` (a SaaS key); writes from a
 * browser carry `Origin`, which the engine checks — a request context is
 * not a browser and sends none, which the engine allows, and the one test
 * that cares sets a foreign one on purpose.
 */
export class Api {
  constructor(
    readonly request: APIRequestContext,
    readonly baseURL: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  with(headers: Record<string, string>): Api {
    return new Api(this.request, this.baseURL, { ...this.headers, ...headers });
  }

  url(path: string): string {
    return `${this.baseURL}${basePath}${path}`;
  }

  async send<T = unknown>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      /** Raw body, for a request that is deliberately not JSON. */
      raw?: string;
      headers?: Record<string, string>;
      query?: Record<string, string | number | boolean>;
    } = {},
  ): Promise<Answer<T>> {
    const url = new URL(this.url(path));
    for (const [key, value] of Object.entries(options.query ?? {}))
      url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { ...this.headers, ...options.headers };
    let data: string | undefined;
    if (options.raw !== undefined) data = options.raw;
    else if (options.body !== undefined) {
      data = JSON.stringify(options.body);
      headers["content-type"] ??= "application/json";
    }
    const response = await this.request.fetch(url.toString(), {
      method,
      headers,
      ...(data === undefined ? {} : { data }),
      maxRedirects: 0,
      failOnStatusCode: false,
    });
    return answer<T>(response);
  }

  get<T = unknown>(path: string, query?: Record<string, string | number | boolean>) {
    return this.send<T>("GET", path, query ? { query } : {});
  }
  post<T = unknown>(path: string, body?: unknown, headers?: Record<string, string>) {
    return this.send<T>("POST", path, {
      ...(body === undefined ? {} : { body }),
      ...(headers ? { headers } : {}),
    });
  }
  patch<T = unknown>(path: string, body: unknown) {
    return this.send<T>("PATCH", path, { body });
  }
  put<T = unknown>(path: string, body: unknown) {
    return this.send<T>("PUT", path, { body });
  }
  delete<T = unknown>(path: string) {
    return this.send<T>("DELETE", path);
  }

  /** `POST` with a `multipart/form-data` body: the CSV upload. */
  async upload<T = unknown>(
    path: string,
    fields: Record<string, string | { name: string; mimeType: string; buffer: Buffer }>,
  ): Promise<Answer<T>> {
    const response = await this.request.post(this.url(path), {
      headers: this.headers,
      multipart: fields,
      failOnStatusCode: false,
    });
    return answer<T>(response);
  }
}

async function answer<T>(response: APIResponse): Promise<Answer<T>> {
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status(), headers: response.headers(), body: body as T, text };
}

/** The envelope's code, or the status when there is none. */
export function errorCode(answer: Answer): string {
  const body = answer.body as { error?: { code?: string } } | null;
  return body?.error?.code ?? String(answer.status);
}

/** Waits until `check` returns a value, polling `every` ms. */
export async function until<T>(
  check: () => Promise<T | undefined | null | false>,
  options: { timeoutMs?: number; every?: number; what?: string } = {},
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, options.every ?? 500));
  }
  throw new Error(
    `Timed out waiting for ${options.what ?? "a condition"}; last state: ${last instanceof Error ? last.message : JSON.stringify(last)}`,
  );
}
