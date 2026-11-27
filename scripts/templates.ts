#!/usr/bin/env bun
/**
 * The migrations that ship with the generator's D1 layer.
 *
 *   bun run templates            # copy them from the engine
 *   bun run templates --check    # fail if they have drifted
 *
 * A generated project has to be able to run `db:migrate` before it can run
 * anything else, so `databases/d1/migrations/` is checked in. The files are
 * owned by the engine (`packages/heyo-crm/migrations/`), where the schema
 * catalog and the contract tests live next to them; the generator carries a
 * byte-for-byte copy, and `--check` is part of `quality`, so the two cannot
 * drift. There is no generation step: the CRM's system schema is
 * hand-written SQL, and models the administrator creates never produce DDL.
 */

import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const repositoryRoot = join(import.meta.dirname, "..");
const source = join(repositoryRoot, "packages", "heyo-crm", "migrations");
const target = join(repositoryRoot, "packages", "create-heyo-crm", "databases", "d1", "migrations");

export interface TemplateMigration {
  file: string;
  contents: string;
}

export async function readEngineMigrations(): Promise<TemplateMigration[]> {
  const files = (await readdir(source))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  if (files.length === 0) throw new Error(`no migrations in ${source}`);
  return Promise.all(
    files.map(async (file) => ({ file, contents: await readFile(join(source, file), "utf8") })),
  );
}

/** Writes them into the generator package. Returns what it wrote. */
export async function writeTemplateMigrations(): Promise<TemplateMigration[]> {
  const migrations = await readEngineMigrations();
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const migration of migrations) {
    await Bun.write(join(target, migration.file), migration.contents);
  }
  return migrations;
}

/** What has drifted, in sentences. Empty means the checked-in files are right. */
export async function checkTemplateMigrations(): Promise<string[]> {
  const problems: string[] = [];
  const expected = await readEngineMigrations();
  for (const migration of expected) {
    const committed = await readFile(join(target, migration.file), "utf8").catch(() => undefined);
    if (committed === undefined) {
      problems.push(`d1: ${migration.file} is missing from the generator`);
      continue;
    }
    if (committed !== migration.contents) {
      problems.push(`d1: ${migration.file} no longer matches packages/heyo-crm/migrations`);
    }
  }
  const present = await readdir(target).catch(() => [] as string[]);
  for (const file of present) {
    if (!expected.some((migration) => migration.file === file)) {
      problems.push(`d1: ${file} is in the generator but not in the engine`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  if (check) {
    const problems = await checkTemplateMigrations();
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    if (problems.length > 0) {
      console.error('\n  Run "bun run templates" to rewrite them.\n');
      process.exitCode = 1;
    } else {
      console.log("  ✓ the shipped migrations match the engine's");
    }
  } else {
    for (const migration of await writeTemplateMigrations()) {
      console.log(`  wrote databases/d1/migrations/${migration.file}`);
    }
  }
}
