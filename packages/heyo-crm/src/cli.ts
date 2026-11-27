#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { MigrationStore, migrationStatus, runMigrations } from "./migrations";
import type { CrmInstance } from "./types/instance";

/**
 * `heyo-crm migrate | status | seed`.
 *
 * There is no `generate` and no `push`. The system schema is files in the
 * repository, and models the administrator creates in the panel are rows,
 * so the CLI only has to apply what is checked in and report what has been.
 * `create-admin` from Heyo CMS is deliberately absent: the first account is
 * created from the register screen, and a CLI path around that would be a
 * second door to keep locked.
 *
 * Outside a Worker there is no D1 binding, so the configuration opens
 * Wrangler's local SQLite under `.wrangler/state`. `HEYO_D1_REMOTE=1` is the
 * only way to point the CLI at production, and nothing here sets it.
 */
const usage = `
  heyo-crm migrate                    apply pending migrations to the local D1
  heyo-crm status                     show applied, pending and modified migrations
  heyo-crm seed [--file <path>]       run the project's seed module

  --config <path>   configuration module (default: ./heyo-crm.config.ts)
  --dir <path>      migrations directory (default: the one in the config)
  --env <path>      environment file (default: ./.dev.vars, then ./.env)
`;

export async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArguments(argv);

  if (!command || command === "help" || flags.has("--help")) {
    console.log(usage);
    return command && command !== "help" ? 1 : 0;
  }

  await loadEnvFile(flags.get("--env"));
  const crm = await loadConfig(flags.get("--config"));

  switch (command) {
    case "migrate":
    case "status":
      return await runMigrationCommand(command, crm, flags);
    case "seed":
      return await runSeed(crm, flags);
    default:
      console.error(`Unknown command: ${command}`);
      console.log(usage);
      return 1;
  }
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

async function runMigrationCommand(
  command: "migrate" | "status",
  crm: CrmInstance,
  flags: Map<string, string>,
): Promise<number> {
  const directory = resolve(flags.get("--dir") ?? crm._config.migrationsDirectory);
  const store = new MigrationStore(directory);
  const adapter = await openDatabase(crm);

  if (command === "migrate") {
    const result = await runMigrations({ adapter, store });
    if (result.applied.length === 0) {
      console.log(`Up to date (${result.alreadyApplied} migration(s) already applied).`);
      return 0;
    }
    for (const id of result.applied) console.log(`Applied ${id}`);
    return 0;
  }

  const status = await migrationStatus({ adapter, store });
  console.log(`Applied:  ${status.applied.length}`);
  for (const id of status.pending) console.log(`  pending  ${id}`);
  for (const id of status.modified) console.log(`  MODIFIED ${id} (applied, then edited)`);
  // A database behind the repository, or a file edited after it ran, is a
  // failed check — CI has to notice without reading the output.
  return status.pending.length > 0 || status.modified.length > 0 ? 1 : 0;
}

/**
 * The adapter, with the one bootstrap the local D1 needs.
 *
 * Wrangler creates the local database the first time *it* touches the
 * binding, and `npm run dev` runs this command before the dev server has
 * ever started. The configuration's factory then throws the message below,
 * and the answer is to ask Wrangler to touch the binding once (`SELECT 1`
 * creates the file) and try again. Nothing is sent anywhere: `--local`
 * never needs an account.
 */
async function openDatabase(crm: CrmInstance) {
  try {
    return await crm.database();
  } catch (error) {
    if (!(error instanceof Error) || !/No local D1 database yet/.test(error.message)) throw error;
    const binding = await wranglerD1Binding();
    if (!binding) throw error;
    console.log(`Creating the local D1 database for binding ${binding}…`);
    const created = spawnSync(
      wranglerExecutable(),
      ["d1", "execute", binding, "--local", "--command", "SELECT 1"],
      { stdio: "pipe", encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
    );
    if (created.status !== 0) {
      throw new Error(
        `wrangler could not create the local D1 database:\n${created.stdout}${created.stderr}`,
      );
    }
    return await crm.database();
  }
}

/** The D1 binding name in `wrangler.json`/`wrangler.jsonc`, or nothing. */
async function wranglerD1Binding(): Promise<string | undefined> {
  for (const file of ["wrangler.json", "wrangler.jsonc"]) {
    const path = resolve(file);
    if (!existsSync(path)) continue;
    try {
      const source = await readFile(path, "utf8");
      // jsonc: comments stripped, trailing commas tolerated.
      const parsed = JSON.parse(
        source
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "")
          .replace(/,(\s*[}\]])/g, "$1"),
      ) as { d1_databases?: { binding?: string }[] };
      const binding = parsed.d1_databases?.[0]?.binding;
      if (binding) return binding;
    } catch {
      // A wrangler file this cannot read is not one this should guess at.
    }
  }
  return undefined;
}

function wranglerExecutable(): string {
  const local = join(
    process.cwd(),
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler",
  );
  return existsSync(local) ? local : "wrangler";
}

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

const seedCandidates = ["heyo-crm.seed.ts", "heyo-crm.seed.js", "seed.ts", "src/heyo-crm.seed.ts"];

/**
 * Runs the project's own seed module: `export async function seed(crm)`.
 *
 * The CRM ships no fixtures of its own; the generator's template ships a
 * seed filled in, so the command is the same in every project.
 */
async function runSeed(crm: CrmInstance, flags: Map<string, string>): Promise<number> {
  const file = flags.get("--file")
    ? resolve(flags.get("--file") as string)
    : await findFile(seedCandidates, "seed module");

  const module = (await importModule(file)) as Record<string, unknown>;
  const seed = module.seed ?? module.default;
  if (typeof seed !== "function") {
    console.error(
      `${file} does not export a seed. Add \`export async function seed(crm) { ... }\`.`,
    );
    return 1;
  }

  await openDatabase(crm);
  await (seed as (instance: CrmInstance) => Promise<void> | void)(crm);
  // The seed wrote through the ordinary API, so it queued ordinary events.
  await crm.drainEvents();
  console.log(`Seeded from ${file}.`);
  return 0;
}

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

export function parseArguments(argv: string[]): {
  command: string | undefined;
  positionals: string[];
  flags: Map<string, string>;
} {
  const flags = new Map<string, string>();
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(argument, next);
      index += 1;
    } else {
      flags.set(argument, "true");
    }
  }

  return { command: positionals[0], positionals, flags };
}

const candidates = [
  "heyo-crm.config.ts",
  "heyo-crm.config.js",
  "heyo-crm.config.mjs",
  "src/heyo-crm.config.ts",
  "app/heyo-crm.config.ts",
];

/**
 * Loads the configuration module. The export may be named `crm` or be the
 * default: both read naturally at the call site.
 */
async function loadConfig(path: string | undefined): Promise<CrmInstance> {
  const file = path ? resolve(path) : await findFile(candidates, "configuration");
  const module = (await importModule(file)) as Record<string, unknown>;

  const candidate = module.crm ?? module.default;
  if (!isCrmInstance(candidate)) {
    throw new Error(`${file} does not export a CRM. Add \`export const crm = heyoCrm({ ... })\`.`);
  }
  return candidate;
}

async function importModule(file: string): Promise<unknown> {
  return await import(isAbsolute(file) ? pathToFileURL(file).href : file);
}

async function findFile(names: string[], label: string): Promise<string> {
  for (const candidate of names) {
    const absolute = resolve(candidate);
    try {
      await stat(absolute);
      return absolute;
    } catch {
      // Keep looking; a missing candidate is the normal case.
    }
  }
  throw new Error(`No ${label} found. Looked for ${names.join(", ")}. Use --config or --file.`);
}

function isCrmInstance(value: unknown): value is CrmInstance {
  return (
    typeof value === "object" &&
    value !== null &&
    "_config" in value &&
    typeof (value as CrmInstance).database === "function" &&
    typeof (value as CrmInstance).handler === "function"
  );
}

/**
 * Reads `.dev.vars` and `.env`, for the half of the project Wrangler does
 * not load them for.
 *
 * `wrangler dev` reads `.dev.vars` into the Worker's `env`; a CLI run in the
 * same directory sees neither, and "the migration cannot find the variable
 * but the app can" is a confusing enough half hour that the twenty lines
 * are worth it. A variable already in the environment always wins.
 */
export async function loadEnvFile(explicit: string | undefined): Promise<void> {
  const files = explicit
    ? [resolve(explicit)]
    : [resolve(".dev.vars"), resolve(".env"), resolve(".env.local")];

  for (const file of files) {
    let contents: string;
    try {
      contents = await readFile(file, "utf8");
    } catch {
      if (explicit) throw new Error(`No environment file at ${file}.`);
      continue;
    }

    for (const line of contents.split("\n")) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      const [, name, rawValue] = match as unknown as [string, string, string];
      if (process.env[name] !== undefined) continue;
      const value = rawValue.trim();
      const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
      process.env[name] = quoted ? (quoted[2] as string) : (value.split(" #")[0] as string).trim();
    }
  }
}

// `import.meta.main` is true only when this file is the entry point, so the
// module stays importable from tests without running the CLI.
if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
