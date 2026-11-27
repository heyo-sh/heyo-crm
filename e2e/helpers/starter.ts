/**
 * The project under test, and the two Workers that serve it.
 *
 * Everything lives under `.heyo-playground/e2e/`, which git ignores: the
 * generated project, the logs, the browser states, the report. The harness
 * writes `harness.json` when the Workers are up; every later project and
 * the teardown read it, because Playwright runs each project in a worker
 * process of its own and a module-level variable would not survive the
 * hop.
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  buildPackages,
  ensureScaffolded,
  execute,
  playgroundDirectory,
  startWorker,
  stopDetached,
  type PackageName,
} from "../../scripts/lib/starter";

export const e2eDirectory = join(playgroundDirectory, "e2e");
/** The generated project. Its basename is the project's name and title. */
export const starterDirectory = join(e2eDirectory, "heyo-crm-e2e");
/** Browser states, accounts, the harness description, the Workers' logs. */
export const stateDirectory = join(e2eDirectory, "state");

export const ports = { main: 4340, fresh: 4341 } as const;

export const persistDirectories = {
  main: join(starterDirectory, ".wrangler", "state"),
  fresh: join(starterDirectory, ".wrangler", "state-fresh"),
} as const;

export interface Harness {
  directory: string;
  /** The shared installation. */
  mainUrl: string;
  mainPid: number | undefined;
  /** An installation with no account, for the first-registration scenarios. */
  freshUrl: string;
  freshPid: number | undefined;
  generatorBin: string;
  tarballs: Record<PackageName, string>;
  startedAt: string;
}

const harnessFile = join(stateDirectory, "harness.json");

export function readHarness(): Harness {
  if (!existsSync(harnessFile)) {
    throw new Error(
      `No harness at ${harnessFile}. Run the suite through "bun run test:e2e" so the "harness" project starts the Workers first.`,
    );
  }
  // Synchronous on purpose: fixtures and `test.describe` bodies read it.
  return JSON.parse(readFileSync(harnessFile, "utf8")) as Harness;
}

export function stagingUrl(): string | undefined {
  const url = process.env.HEYO_E2E_STAGING_URL;
  return url && url.length > 0 ? url.replace(/\/+$/, "") : undefined;
}

/**
 * Build → generate → install → typecheck → migrate → build → serve.
 *
 * The order is the README's and the DEPLOYMENT runbook's: the project is
 * type-checked and built the way a reader builds it before deploying, and
 * the Worker the tests talk to is that production bundle. The shared
 * database is migrated by `heyo-crm migrate` (the `db:migrate` script); the
 * empty one by `wrangler d1 migrations apply --local`, which is the
 * `db:migrate:remote` path minus `--remote` — so both runners are proven
 * to accept the same files.
 */
export async function setUp(log: (line: string) => void): Promise<Harness> {
  await mkdir(stateDirectory, { recursive: true });
  const env = process.env;

  if (env.HEYO_E2E_SKIP_BUILD !== "1") await buildPackages(log);
  const scaffolded = await ensureScaffolded({
    directory: starterDirectory,
    packageManager: "npm",
    fresh: env.HEYO_E2E_FRESH === "1",
    log,
  });

  const run = async (label: string, command: string, args: string[]) => {
    log(`${label}…`);
    const result = await execute(command, args, { cwd: starterDirectory });
    if (result.code !== 0) throw new Error(`${label} failed:\n${result.output}`);
  };

  if (env.HEYO_E2E_SKIP_TYPECHECK !== "1") await run("typecheck", "npm", ["run", "typecheck"]);

  // Two empty databases every run: the contract starts at "no accounts".
  await rm(persistDirectories.main, { recursive: true, force: true });
  await rm(persistDirectories.fresh, { recursive: true, force: true });
  await run("db:migrate (heyo-crm migrate on the local D1)", "npm", ["run", "db:migrate"]);
  await run("build (react-router build)", "npm", ["run", "build"]);
  await run("migrating the second database (wrangler d1 migrations apply --local)", "npx", [
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    persistDirectories.fresh,
  ]);

  log(`starting the Worker on :${ports.main} (shared installation)…`);
  const main = await startWorker({
    directory: starterDirectory,
    port: ports.main,
    persistTo: persistDirectories.main,
    output: join(stateDirectory, "main.log"),
    detach: true,
  });
  log(`starting the Worker on :${ports.fresh} (empty installation)…`);
  const fresh = await startWorker({
    directory: starterDirectory,
    port: ports.fresh,
    persistTo: persistDirectories.fresh,
    output: join(stateDirectory, "fresh.log"),
    detach: true,
  });

  const harness: Harness = {
    directory: starterDirectory,
    mainUrl: main.url,
    mainPid: main.pid,
    freshUrl: fresh.url,
    freshPid: fresh.pid,
    generatorBin: scaffolded.generatorBin,
    tarballs: scaffolded.tarballs,
    startedAt: new Date().toISOString(),
  };
  await writeFile(harnessFile, `${JSON.stringify(harness, null, 2)}\n`);
  return harness;
}

export async function tearDown(): Promise<void> {
  if (!existsSync(harnessFile)) return;
  const harness = JSON.parse(await readFile(harnessFile, "utf8")) as Harness;
  await stopDetached(harness.mainPid, ports.main);
  await stopDetached(harness.freshPid, ports.fresh);
  await rm(harnessFile, { force: true });
}
