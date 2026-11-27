import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { persistDirectories } from "./starter";

/**
 * The local D1 behind the Worker, read directly.
 *
 * Where a test needs proof that nothing was half-written — a refused
 * allocation left no batch, no timeline line and no outbox row — the API
 * is not the witness, because the API is the thing under test. Miniflare
 * keeps D1 as a SQLite file under the persist directory, named after a
 * hash of the binding; this opens that file read-only beside the running
 * Worker (WAL mode makes that safe) and runs one query per call, so every
 * answer is the state at the moment of asking.
 */
export function d1File(which: keyof typeof persistDirectories = "main"): string {
  const root = join(persistDirectories[which], "v3", "d1", "miniflare-D1DatabaseObject");
  const candidates = readdirSync(root)
    .filter((name) => /^[0-9a-f]{16,}\.sqlite$/.test(name))
    .map((name) => ({ name, at: statSync(join(root, name)).mtimeMs }))
    .sort((left, right) => right.at - left.at);
  const newest = candidates[0];
  if (!newest) throw new Error(`No D1 database under ${root}.`);
  return join(root, newest.name);
}

export function query<T extends Record<string, unknown>>(
  sql: string,
  params: (string | number | null)[] = [],
  which: keyof typeof persistDirectories = "main",
): T[] {
  const database = new DatabaseSync(d1File(which), { readOnly: true });
  try {
    return database.prepare(sql).all(...params) as T[];
  } finally {
    database.close();
  }
}

export function count(
  sql: string,
  params: (string | number | null)[] = [],
  which: keyof typeof persistDirectories = "main",
): number {
  const [row] = query<{ n: number }>(`SELECT COUNT(*) AS n FROM (${sql})`, params, which);
  return Number(row?.n ?? 0);
}
