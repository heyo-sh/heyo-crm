/**
 * A generated project, from the packages as `npm pack` would publish them.
 *
 * Shared by two callers that must agree on what "the project a reader gets"
 * means: `scripts/examples.ts`, which generates the example under
 * `examples/` and smokes it against the dev server, and the Playwright
 * harness under `e2e/`, which generates a throwaway project, builds it for
 * production and runs the panel and the API on `wrangler dev`. One module,
 * so a tarball that misses a file from `package.json#files` fails both the
 * same way — and so the E2E suite never tests a project the generator did
 * not write.
 *
 * Node APIs only. The examples script runs on Bun, Playwright's runner on
 * Node, and this file is imported by both.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { PackageManager } from "../../packages/create-heyo-crm/src/types";

export const repositoryRoot = join(import.meta.dirname, "..", "..");
/** Tarballs, logs and the packed generator; ignored by git. */
export const playgroundDirectory = join(repositoryRoot, ".heyo-playground");
const packages = ["heyo-crm", "heyo-crm-admin", "create-heyo-crm"] as const;
export type PackageName = (typeof packages)[number];

const quietEnv = {
  WRANGLER_SEND_METRICS: "false",
};

// ---------------------------------------------------------------------------
// Building and packing
// ---------------------------------------------------------------------------

/**
 * The packages a project installs, built first.
 *
 * All three, because a project mounts the panel (`assets: adminAssets()`)
 * and is written by the generator's `bin`: each resolves to its `dist`, and
 * a stale one would be served without saying so.
 */
export async function buildPackages(log: (line: string) => void = () => undefined): Promise<void> {
  for (const name of packages) {
    log(`building @heyo-sh/${name}…`);
    const result = await execute("bun", ["run", "--filter", `@heyo-sh/${name}`, "build"], {
      cwd: repositoryRoot,
    });
    if (result.code !== 0) throw new Error(`@heyo-sh/${name} failed to build:\n${result.output}`);
  }
}

/**
 * `npm pack` for each package, into the playground, under a name no cache
 * has seen.
 *
 * `npm pack` names its output after the version, which does not move while
 * a feature is being written, and npm keys its cache by the specifier — so
 * new bytes under the same name would reinstall the old copy silently. The
 * tarball is renamed after its own digest, and the ones it replaces are
 * swept.
 */
async function packTarballs(): Promise<Record<PackageName, string>> {
  await mkdir(playgroundDirectory, { recursive: true });
  const tarballs = {} as Record<PackageName, string>;
  for (const name of packages) {
    const packed = await execute(
      "npm",
      ["pack", "--json", "--pack-destination", playgroundDirectory],
      { cwd: join(repositoryRoot, "packages", name) },
    );
    if (packed.code !== 0) throw new Error(packed.output);
    const [{ filename }] = JSON.parse(packed.output) as [{ filename: string }];
    tarballs[name] = await stampTarball(name, join(playgroundDirectory, filename));
  }
  return tarballs;
}

async function stampTarball(name: string, packed: string): Promise<string> {
  const digest = createHash("sha256")
    .update(await readFile(packed))
    .digest("hex")
    .slice(0, 16);
  const stamped = join(playgroundDirectory, `heyo-sh-${name}-${digest}.tgz`);
  await rename(packed, stamped);
  const stale = new RegExp(`^heyo-sh-${name}-(?:[0-9a-f]{16}|\\d+\\.\\d+\\.\\d+)\\.tgz$`);
  for (const entry of await readdir(playgroundDirectory)) {
    if (!stale.test(entry) || join(playgroundDirectory, entry) === stamped) continue;
    await rm(join(playgroundDirectory, entry), { force: true });
  }
  return stamped;
}

// ---------------------------------------------------------------------------
// Scaffolding
// ---------------------------------------------------------------------------

export interface ScaffoldOptions {
  /** The project's directory. Its basename is the project name. */
  directory: string;
  packageManager: PackageManager;
  /** Regenerate even when the directory is already a project. */
  fresh?: boolean;
  log?: (line: string) => void;
}

export interface Scaffolded {
  directory: string;
  tarballs: Record<PackageName, string>;
  /** The packed generator, unpacked with its dependency installed: `node <bin>`. */
  generatorBin: string;
}

/**
 * Writes the project with the generator, the first time it is needed, and
 * installs it from tarballs.
 *
 * The three packages arrive as tarballs from `npm pack`, so `node_modules`
 * holds a snapshot of a `dist` rather than a link to it — which also
 * catches a file missing from `package.json#files` and an unresolved
 * `workspace:*`. A `dist` newer than the installed copy is repacked and
 * reinstalled before the project boots.
 */
export async function ensureScaffolded(options: ScaffoldOptions): Promise<Scaffolded> {
  const { directory, packageManager } = options;
  const log = options.log ?? (() => undefined);
  const name = directory.split("/").pop() as string;
  const parent = join(directory, "..");

  if (options.fresh) await rm(directory, { recursive: true, force: true });
  const scaffolded = isScaffolded(directory);
  const installed = existsSync(join(directory, "node_modules"));
  const tarballs = await packTarballs();
  const generatorBin = await unpackGenerator(tarballs["create-heyo-crm"]);
  if (scaffolded) await addNewMigrations(directory, log);
  if (scaffolded && installed && !(await packagesAreStale(directory))) {
    return { directory, tarballs, generatorBin };
  }

  if (!scaffolded) {
    log(`scaffolding ${name} with create-heyo-crm (from the packed tarball)…`);
    await rm(directory, { recursive: true, force: true });
    await mkdir(parent, { recursive: true });
    // The generator itself runs from its tarball too, not from `src`: that
    // is the one way to find out that `templates/` made it into `files`.
    const result = await execute(
      "node",
      [generatorBin, name, "--package-manager", packageManager, "--no-install"],
      { cwd: parent },
    );
    if (result.code !== 0 || !isScaffolded(directory)) {
      throw new Error(`the packed create-heyo-crm failed:\n${result.output}`);
    }
  } else if (installed) {
    log(`${name} has an older @heyo-sh build installed; refreshing…`);
  }

  const manifestPath = join(directory, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const dependency of ["heyo-crm", "heyo-crm-admin"] as const) {
    manifest.dependencies[`@heyo-sh/${dependency}`] = `file:${tarballs[dependency]}`;
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // A `.dev.vars` so the Worker's env has the names the configuration reads;
  // the values are the example file's own placeholders. Copied, not moved:
  // the project should still look exactly as the generator wrote it.
  const vars = join(directory, ".dev.vars");
  if (!existsSync(vars))
    await copyFile(join(directory, ".dev.vars.example"), vars).catch(() => undefined);

  // Installed with npm whatever the package manager under test: the panel
  // declares the engine as a peer at an exact version, and until the
  // packages are published only npm resolves that peer against a `file:`
  // tarball. The scripts (`dev`, `build`, `typecheck`) run with the chosen
  // manager, which is the half a reader's machine exercises.
  log(`installing ${name}… (this takes a minute the first time)`);
  const result = await execute("npm", ["install", "--no-audit", "--no-fund"], { cwd: directory });
  if (result.code !== 0) throw new Error(`npm install failed for ${name}:\n${result.output}`);
  return { directory, tarballs, generatorBin };
}

/**
 * Migrations the generator ships today that a project written earlier does
 * not have yet, copied in — and only those. A file the project already has
 * is never touched: it was applied with a checksum, and rewriting it would
 * be the one thing `heyo-crm status` exists to catch. This is what keeps an
 * example generated last week bootable after the engine gained a table,
 * the way a reader upgrading the packages adds the new files by hand.
 */
async function addNewMigrations(directory: string, log: (line: string) => void): Promise<void> {
  const source = join(
    repositoryRoot,
    "packages",
    "create-heyo-crm",
    "databases",
    "d1",
    "migrations",
  );
  const target = join(directory, "migrations");
  if (!existsSync(target)) return;
  for (const file of await readdir(source)) {
    if (!file.endsWith(".sql") || existsSync(join(target, file))) continue;
    await copyFile(join(source, file), join(target, file));
    log(`added migrations/${file}`);
  }
}

export function isScaffolded(directory: string): boolean {
  return existsSync(join(directory, "package.json"));
}

/**
 * Unpacks the packed generator the way `npm create` would: into a scratch
 * directory, its one dependency installed from the registry, its `bin`
 * ready for Node. This is the only place `templates/`, `deployments/` and
 * `databases/` are proven to be inside `files`.
 */
async function unpackGenerator(tarball: string): Promise<string> {
  const scratch = join(playgroundDirectory, "create-heyo-crm");
  const stamp = join(scratch, ".tarball");
  const bin = join(scratch, "package", "dist", "index.js");
  if (existsSync(bin) && (await readFile(stamp, "utf8").catch(() => "")) === tarball) return bin;

  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true });
  const unpacked = await execute("tar", ["-xzf", tarball, "-C", scratch]);
  if (unpacked.code !== 0) throw new Error(unpacked.output);
  const installed = await execute(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"],
    { cwd: join(scratch, "package") },
  );
  if (installed.code !== 0)
    throw new Error(`could not install the packed generator:\n${installed.output}`);
  await writeFile(stamp, tarball);
  return bin;
}

/**
 * Whether the project is running an older build than the repository has.
 *
 * The installed *directory's* mtime, not a file's: `npm pack` normalises
 * every file's timestamp inside the tarball, so a file would always look
 * older than the build and the project would reinstall on every run.
 */
async function packagesAreStale(directory: string): Promise<boolean> {
  for (const name of ["heyo-crm", "heyo-crm-admin"]) {
    const built = await newestFileTime(join(repositoryRoot, "packages", name, "dist"));
    const installed = await stat(join(directory, "node_modules", "@heyo-sh", name)).catch(
      () => null,
    );
    if (built === 0) continue;
    if (!installed || built > installed.mtimeMs) return true;
  }
  return false;
}

async function newestFileTime(path: string): Promise<number> {
  let newest = 0;
  const visit = async (entry: string): Promise<void> => {
    const info = await stat(entry).catch(() => null);
    if (!info) return;
    newest = Math.max(newest, info.mtimeMs);
    if (!info.isDirectory()) return;
    for (const child of await readdir(entry)) await visit(join(entry, child));
  };
  await visit(path);
  return newest;
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface RunningServer {
  /** Where it answered: `http://127.0.0.1:<port>` or the IPv6 twin. */
  url: string;
  pid: number | undefined;
  stop(): Promise<void>;
}

interface StartOptions {
  directory: string;
  port: number;
  /** A log file, or the parent's stdio. */
  output: "inherit" | string;
  /** The URL path polled until it answers 2xx. */
  readyPath: string;
  env?: Record<string, string>;
  /** Spawn detached and unreferenced, so a parent that exits leaves it running. */
  detach?: boolean;
  timeoutMs?: number;
}

/**
 * `<pm> run dev -- --port N`, exactly as the README says, so the migration
 * step the script performs is the one a reader's first run performs: on a
 * fresh checkout there is no local D1 yet and `heyo-crm migrate` has to
 * create it.
 */
export async function startDevServer(
  packageManager: PackageManager,
  options: Omit<StartOptions, "readyPath">,
): Promise<RunningServer> {
  const [executable, ...args] = runScript(packageManager, "dev");
  // npm needs `--` to forward arguments to the script; pnpm, yarn and bun
  // forward them as they are and would hand a literal `--` to Vite.
  const separator = packageManager === "npm" ? ["--"] : [];
  return startProcess(
    executable,
    [...args, ...separator, "--port", String(options.port), "--strictPort"],
    {
      ...options,
      readyPath: "/api/heyo-crm/health",
      env: { NODE_ENV: "development", BROWSER: "none", CI: "1", ...options.env },
    },
  );
}

/**
 * The production Worker, locally: `wrangler dev` over the output of
 * `react-router build`, which is what the project's `start` script runs.
 *
 * The Vite plugin leaves `.wrangler/deploy/config.json` pointing Wrangler
 * at the built configuration, so this is the deployed Worker's own bundle
 * with the local D1, R2 and queue behind it. `--persist-to` picks the
 * state directory, so two Workers from one build can run on two databases.
 * `--test-scheduled` exposes the cron at `/cdn-cgi/handler/scheduled`, and
 * the inspector port is left to the OS so two instances never collide.
 */
export async function startWorker(
  options: Omit<StartOptions, "readyPath"> & { persistTo: string },
): Promise<RunningServer> {
  return startProcess(
    "npx",
    [
      "wrangler",
      "dev",
      "--port",
      String(options.port),
      "--ip",
      "127.0.0.1",
      "--inspector-port",
      "0",
      "--persist-to",
      options.persistTo,
      "--test-scheduled",
      "--show-interactive-dev-session=false",
    ],
    { ...options, readyPath: "/api/heyo-crm/health" },
  );
}

async function startProcess(
  executable: string,
  args: string[],
  options: StartOptions,
): Promise<RunningServer> {
  const busy = await portListeners(options.port);
  if (busy.length > 0) {
    throw new Error(`port ${options.port} is already in use by pid ${busy.join(", ")}.`);
  }

  let logFile: number | undefined;
  if (options.output !== "inherit") logFile = openSync(options.output, "w");

  const child = spawn(executable, args, {
    cwd: options.directory,
    detached: true,
    stdio: logFile === undefined ? "inherit" : ["ignore", logFile, logFile],
    env: { ...process.env, ...quietEnv, ...options.env },
  });
  if (options.detach) child.unref();

  const server: RunningServer = {
    url: `http://127.0.0.1:${options.port}`,
    pid: child.pid,
    stop: async () => {
      await stopProcess(child, options.port);
      if (logFile !== undefined) closeSync(logFile);
    },
  };

  try {
    server.url = await waitForServer(
      options.port,
      options.readyPath,
      child,
      options.timeoutMs ?? 180_000,
    );
  } catch (error) {
    await server.stop();
    const log = options.output === "inherit" ? "" : `\n${await tail(options.output, 40)}`;
    throw new Error(`${errorMessage(error)}${log}`);
  }
  return server;
}

async function waitForServer(
  port: number,
  path: string,
  child: ChildProcess,
  timeoutMs: number,
): Promise<string> {
  const candidates = [`http://127.0.0.1:${port}`, `http://[::1]:${port}`];
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`the server on port ${port} exited early (${child.exitCode}).`);
    for (const candidate of candidates) {
      try {
        const response = await fetch(`${candidate}${path}`, { signal: AbortSignal.timeout(5_000) });
        await response.arrayBuffer();
        if (response.ok) return candidate;
      } catch {
        // Connection refused until the server finishes its first compile.
      }
    }
    await sleep(500);
  }
  throw new Error(`nothing answered on port ${port} within ${Math.round(timeoutMs / 1000)}s.`);
}

async function stopProcess(child: ChildProcess, port: number): Promise<void> {
  if (child.pid !== undefined && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    signalGroup(child.pid, "SIGTERM");
    const timeout = sleep(5_000).then(() => "timeout" as const);
    if ((await Promise.race([exited, timeout])) === "timeout") signalGroup(child.pid, "SIGKILL");
  }
  await killPortListeners(port);
}

/** Stops a server this process did not start: by its group, then by its port. */
export async function stopDetached(pid: number | undefined, port: number): Promise<void> {
  if (pid !== undefined) {
    signalGroup(pid, "SIGTERM");
    await sleep(1_000);
    signalGroup(pid, "SIGKILL");
  }
  await killPortListeners(port);
}

function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone, which is the outcome this asked for.
  }
}

async function portListeners(port: number): Promise<number[]> {
  const result = await execute("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  return result.output
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

export async function killPortListeners(port: number): Promise<number[]> {
  const killed = new Set<number>();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const listeners = await portListeners(port);
    if (listeners.length === 0) return [...killed];
    for (const pid of listeners) {
      killed.add(pid);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Exited between the listing and the signal.
      }
    }
    await sleep(300);
  }
  return [...killed];
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

export function runScript(manager: PackageManager, script: string): [string, ...string[]] {
  switch (manager) {
    case "npm":
      return ["npm", "run", script];
    case "pnpm":
      return ["pnpm", "run", script];
    case "yarn":
      return ["yarn", script];
    case "bun":
      return ["bun", "run", script];
  }
}

export async function execute(
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    let output = "";
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: { ...process.env, ...quietEnv, ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: 1, output: errorMessage(error) });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (error) => resolve({ code: 1, output: `${output}${errorMessage(error)}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

export async function tail(path: string, lines: number): Promise<string> {
  try {
    const content = await readFile(path, "utf8");
    return content.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
