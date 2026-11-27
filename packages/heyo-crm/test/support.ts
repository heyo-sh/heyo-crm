import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { hashToken, randomToken } from "../src/auth/crypto";
import { heyoCrm } from "../src/config";
import { d1 } from "../src/db/d1";
import { sqlite } from "../src/db/sqlite";
import { fakeD1 } from "./fake-d1";
import type { Actor, Role } from "../src/types/actor";
import type { FilesBinding, HeyoCrmConfig, QueueBinding } from "../src/types/config";
import type { CrmInstance } from "../src/types/instance";

/**
 * A migrated engine on an in-memory SQLite, with the few rows every suite
 * about models and records needs: an administrator and two salespeople.
 *
 * Every migration in `migrations/` is applied, in order, so a suite is
 * always testing the schema a fresh installation gets.
 */
export interface Harness {
  crm: CrmInstance;
  database: Database;
  /** A request against the handler, as the browser or the SaaS would make it. */
  call(path: string, init?: RequestInit): Promise<Response>;
  /** A session cookie header for the user. */
  as(userId: string): Promise<{ headers: Record<string, string> }>;
  actor(userId: string): Actor;
}

export const users = {
  admin: { id: "usr_owner", email: "owner@x.pl", name: "Owner", role: "admin" as Role },
  anna: { id: "usr_anna", email: "anna@x.pl", name: "Anna", role: "sales" as Role },
  bartek: { id: "usr_bartek", email: "bartek@x.pl", name: "Bartek", role: "sales" as Role },
};

export async function applyMigrations(crm: CrmInstance): Promise<void> {
  const adapter = await crm.database();
  const directory = join(import.meta.dirname, "../migrations");
  const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
  for (const file of files) {
    await adapter.applyMigration({
      id: file.replace(/\.sql$/, ""),
      content: await readFile(join(directory, file), "utf8"),
    });
  }
}

export async function createHarness(
  config: Partial<HeyoCrmConfig> = {},
  options: { driver?: "sqlite" | "d1" } = {},
): Promise<Harness> {
  const database = new Database(":memory:");
  // `d1`: the fake binding over the same SQLite, so a suite about
  // `batch()` runs on the driver that has no interactive transactions.
  const adapter = options.driver === "d1" ? d1(fakeD1(database)) : sqlite(database);
  const crm = heyoCrm({ database: adapter, ...config });
  await applyMigrations(crm);

  const now = Date.now();
  for (const user of Object.values(users)) {
    database.run(
      `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [user.id, user.email, user.name, user.role, now, now],
    );
  }

  const sessions = new Map<string, string>();
  return {
    crm,
    database,
    call: (path, init) => crm.handler(new Request(`http://crm.test${path}`, init)),
    async as(userId) {
      let token = sessions.get(userId);
      if (!token) {
        token = randomToken();
        database.run(
          `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
          [
            `ses_${userId}_${sessions.size}`,
            userId,
            await hashToken(token),
            Date.now() + 3_600_000,
            Date.now(),
          ],
        );
        sessions.set(userId, token);
      }
      return { headers: { cookie: `heyo_crm_session=${token}` } };
    },
    actor(userId) {
      const user = Object.values(users).find((entry) => entry.id === userId);
      if (!user) throw new Error(`no such test user: ${userId}`);
      return {
        id: user.id,
        source: "session",
        role: user.role,
        permissions:
          user.role === "admin"
            ? ["*"]
            : [
                "clients:read",
                "clients:create",
                "clients:update",
                "records:read",
                "records:create",
                "records:update",
                "timeline:read",
                "sales:read",
                "panel:read",
              ],
      };
    },
  };
}

/** `POST`/`PATCH` with a JSON body, from the panel (same origin, labelled). */
export function jsonRequest(
  method: string,
  body: unknown,
  extra: { headers?: Record<string, string> } = {},
): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", "x-heyo-crm-client": "admin", ...extra.headers },
    body: JSON.stringify(body),
  };
}

export async function body<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/**
 * R2 and the queue, in memory.
 *
 * The import pipeline is driven exactly as the Worker drives it: a file
 * put into the store, a message sent to the queue, the message handed to
 * `crm.queue.consume()`. `drain()` is the consumer loop; `deliveries` is
 * the count a test uses to prove a redelivered message changes nothing.
 */
export class MemoryFiles implements FilesBinding {
  readonly objects = new Map<string, string>();

  async put(key: string, value: ArrayBuffer | string | ReadableStream): Promise<void> {
    this.objects.set(
      key,
      typeof value === "string" ? value : new TextDecoder().decode(value as ArrayBuffer),
    );
  }

  async get(key: string) {
    const value = this.objects.get(key);
    if (value === undefined) return null;
    return {
      arrayBuffer: async () => new TextEncoder().encode(value).buffer as ArrayBuffer,
      text: async () => value,
    };
  }

  async delete(key: string | string[]): Promise<void> {
    for (const entry of Array.isArray(key) ? key : [key]) this.objects.delete(entry);
  }
}

export class MemoryQueue implements QueueBinding {
  readonly messages: unknown[] = [];
  deliveries = 0;

  async send(body: unknown): Promise<void> {
    this.messages.push(body);
  }

  async sendBatch(messages: { body: unknown }[]): Promise<void> {
    for (const message of messages) this.messages.push(message.body);
  }

  /** Consumes every message, including the ones consuming produces. */
  async drain(crm: CrmInstance, options: { max?: number } = {}): Promise<number> {
    let handled = 0;
    while (this.messages.length > 0 && handled < (options.max ?? 10_000)) {
      const message = this.messages.shift();
      this.deliveries += 1;
      await crm.queue.consume(message);
      handled += 1;
    }
    return handled;
  }
}
