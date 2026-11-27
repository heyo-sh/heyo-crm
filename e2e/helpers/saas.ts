import type { PlaywrightWorkerArgs } from "@playwright/test";

import { noState } from "./accounts";
import { Api, type Answer } from "./api";

/**
 * What the SaaS sends: the body of `POST /v1/events`.
 *
 * `id` is the SaaS's own idempotency key — `signup:<user id>` in the
 * README's example — so a retry carries the same one.
 */
export interface SaasEvent {
  id: string;
  type: string;
  occurred_at: string;
  client: { external_id?: string; email?: string };
  data?: Record<string, unknown>;
}

export interface EventAnswer {
  event: { id: string; status: string; type?: string };
  client: {
    id: string;
    lifecycle: string;
    owner: { id: string; name: string | null; email: string } | null;
  } | null;
  replayed: boolean;
}

export interface SaasClient {
  id: string;
  external_id: string | null;
  email: string | null;
  name: string | null;
  lifecycle: string;
  status: string;
  owner: { id: string; name: string | null; email: string } | null;
  [key: string]: unknown;
}

/**
 * The SaaS, simulated: a client of the CRM's `/v1` API with a key an
 * administrator issued. No session, no cookie — exactly the position a
 * foreign application is in.
 */
export class Saas {
  readonly api: Api;

  constructor(
    api: Api,
    readonly key: string,
  ) {
    this.api = api.with({ authorization: `Bearer ${key}` });
  }

  static async connect(
    playwright: PlaywrightWorkerArgs["playwright"],
    baseURL: string,
    key: string,
  ): Promise<Saas> {
    // A key and nothing else: no session cookie inherited from the test.
    const context = await playwright.request.newContext({ baseURL, storageState: noState });
    return new Saas(new Api(context, baseURL), key);
  }

  /** Reports what a client did. */
  report(event: SaasEvent): Promise<Answer<EventAnswer>> {
    return this.api.post<EventAnswer>("/v1/events", event);
  }

  client(externalId: string): Promise<Answer<SaasClient>> {
    return this.api.get<SaasClient>(`/v1/clients/${encodeURIComponent(externalId)}`);
  }

  clientByEmail(email: string): Promise<Answer<SaasClient>> {
    return this.api.get<SaasClient>("/v1/clients", { email });
  }

  upsert(externalId: string, data: Record<string, unknown>): Promise<Answer<SaasClient>> {
    return this.api.put<SaasClient>(`/v1/clients/${encodeURIComponent(externalId)}`, data);
  }
}

/** `2026-03-01T10:00:00.000Z` plus `minutes`, for events out of order. */
export function at(minutesFromEpoch: number, epoch = "2026-03-01T10:00:00.000Z"): string {
  return new Date(new Date(epoch).getTime() + minutesFromEpoch * 60_000).toISOString();
}
