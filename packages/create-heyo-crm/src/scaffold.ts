import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  packageManagerExecCommand,
  packageManagerField,
  packageManagerInstallCommand,
  packageManagerRunCommand,
} from "./package-manager";
import { assertProjectName } from "./project-name";
import type { CreateOptions } from "./types";
import {
  copyTemplate,
  mergePackageJson,
  readJson,
  replacePlaceholders as replace,
  writeJson,
} from "./utils";

const packageRoot = resolve(import.meta.dirname, "..");

/** Files a later layer adds to rather than replaces. */
const mergedFiles = ["package.json", "wrangler.json"];

/**
 * The configuration is one file, and this is how the layers get into it.
 *
 * A generated project has exactly one `heyo-crm.config.ts`: the database
 * and the Worker's bindings live in it alongside the CRM's own settings,
 * not in sibling modules it imports. Each layer ships fragments instead of
 * modules: `config.imports.fragment` (import lines, concatenated in layer
 * order) and `config.database` / `config.platform` (a declaration block).
 * They are `.fragment` rather than `.ts` because none of them is a valid
 * module on its own. The mechanism is `create-heyo-cms`'s, unchanged.
 */
const configFile = "heyo-crm.config.ts";

const configSlots = {
  "config.database.fragment": "DATABASE_CONFIG",
  "config.platform.fragment": "PLATFORM_CONFIG",
} as const;

const importsFragment = "config.imports.fragment";

/** The fixed stack, so the help text and the error below agree. */
export const STACK = {
  template: "react-router",
  deployment: "cloudflare",
  database: "d1",
} as const;

/**
 * Options this generator does not take, with the reason.
 *
 * `create-heyo-cms` accepts `--template`, `--deployment`, `--database` and
 * `--storage`; somebody who has used it will type them here. Each is
 * refused before a file is written, naming the one value it has.
 */
export function unsupportedOptionError(flag: string, value: string | undefined): Error {
  const fixed: Record<string, string> = {
    "--template": `React Router (${STACK.template})`,
    "--deployment": `Cloudflare Workers (${STACK.deployment})`,
    "--database": `Cloudflare D1 (${STACK.database})`,
    "--storage": "Cloudflare R2",
  };
  const what = fixed[flag];
  return new Error(
    what
      ? `${flag}${value ? ` ${value}` : ""} is not an option: Heyo CRM runs on ${what} only. Drop the flag.`
      : `Unknown option: ${flag}`,
  );
}

/**
 * Writes the project.
 *
 * Three layers, each one a directory in this package and each one applied
 * in full: the template (the framework and the single file that mounts the
 * CRM), the deployment (the Worker, its bindings and its cron) and the
 * database (the D1 fragment and the migrations that come with it).
 */
export async function scaffoldProject(options: CreateOptions): Promise<{ projectPath: string }> {
  const cwd = options.cwd ?? process.cwd();
  const projectName = assertProjectName(options.projectName);

  const projectPath = resolve(cwd, projectName);
  if (existsSync(projectPath)) {
    throw new Error(`Directory already exists: ${projectPath}`);
  }

  const placeholders = {
    PROJECT_NAME: projectName,
    HEYO_CRM_VERSION: options.heyoCrmVersion ?? "latest",
    PACKAGE_MANAGER: packageManagerField(options.packageManager),
    // Documentation that is wrong for the reader's package manager is
    // documentation they have to translate, so the README is written in
    // theirs.
    PACKAGE_MANAGER_RUN: packageManagerRunCommand(options.packageManager, "").trim(),
    PACKAGE_MANAGER_EXEC: packageManagerExecCommand(options.packageManager, "").trim(),
  };

  const layers = [
    join(packageRoot, "templates", STACK.template),
    join(packageRoot, "deployments", STACK.deployment, STACK.template),
    join(packageRoot, "databases", STACK.database),
  ];

  // The name is one directory segment; an atomic mkdir also refuses a path
  // created between the earlier existence check and this write.
  await mkdir(projectPath);

  // `package.json` and `wrangler.json` are merged rather than overwritten:
  // the deployment adds scripts without restating the framework's, and the
  // D1 layer adds a binding without knowing what else is in the Worker's
  // configuration. Every other file belongs to the last layer that wrote it.
  const merged = new Map<string, Record<string, unknown>>();
  const fragments: string[] = [];
  const configImports: string[] = [];
  const configBlocks = new Map<string, string>();

  for (const layer of layers) {
    if (!existsSync(layer)) continue;
    for (const name of mergedFiles) {
      if (!existsSync(join(layer, name))) continue;
      const overlay = await readJson<Record<string, unknown>>(join(layer, name));
      const base = merged.get(name);
      merged.set(name, base ? mergePackageJson(base, overlay) : overlay);
    }
    const fragment = join(layer, "env.fragment");
    if (existsSync(fragment)) fragments.push(await readFile(fragment, "utf8"));

    const imports = join(layer, importsFragment);
    if (existsSync(imports)) configImports.push((await readFile(imports, "utf8")).trim());
    for (const [name, slot] of Object.entries(configSlots)) {
      const path = join(layer, name);
      if (!existsSync(path)) continue;
      configBlocks.set(slot, (await readFile(path, "utf8")).trim());
    }

    await copyLayer(layer, projectPath, placeholders);
  }

  await assembleConfig(projectPath, configImports, configBlocks, placeholders);

  for (const [name, contents] of merged) {
    await writeJson(
      join(projectPath, name),
      JSON.parse(replace(JSON.stringify(contents), placeholders)) as unknown,
    );
  }

  // One `.dev.vars.example`, assembled from the layers that need a variable.
  // `.dev.vars` is what `wrangler dev` and the Vite plugin load into the
  // Worker's `env`; the CLI reads the same file. One file, one spelling.
  await writeFile(
    join(projectPath, ".dev.vars.example"),
    `${fragments.map((fragment) => replace(fragment, placeholders).trim()).join("\n\n")}\n`,
  );

  // npm refuses to publish a file called `.gitignore`, and every generator
  // hits this: it ships as `gitignore` and is renamed on the way out.
  const shipped = join(projectPath, "gitignore");
  if (existsSync(shipped)) await rename(shipped, join(projectPath, ".gitignore"));
  if (options.packageManager === "yarn") {
    await writeFile(join(projectPath, ".yarnrc.yml"), "nodeLinker: node-modules\n");
  }

  if (options.install) {
    await installDependencies(projectPath, options.packageManager);
  }
  return { projectPath };
}

/**
 * Writes the one configuration file, with the layers' pieces in it.
 *
 * A slot a layer did not fill would leave `{{DATABASE_CONFIG}}` in the file
 * the reader is told to open first, so the generator refuses instead.
 */
async function assembleConfig(
  projectPath: string,
  imports: string[],
  blocks: Map<string, string>,
  placeholders: Record<string, string>,
): Promise<void> {
  const path = join(projectPath, configFile);
  if (!existsSync(path)) return;

  const source = await readFile(path, "utf8");
  const values: Record<string, string> = { ...placeholders, CONFIG_IMPORTS: mergeImports(imports) };
  for (const slot of Object.values(configSlots)) values[slot] = blocks.get(slot) ?? "";

  const written = replace(source, values);
  const unfilled = /\{\{([A-Z0-9_]+)\}\}/.exec(written);
  if (unfilled) {
    throw new Error(
      `${configFile} still has an unfilled ${unfilled[0]} placeholder; a layer is missing its fragment.`,
    );
  }
  await writeFile(path, written);
}

/**
 * The layers' import lines, as few statements as they can honestly be.
 *
 * Merged per module, with type-only imports kept apart from value imports
 * because they are not the same statement — one is erased at build time
 * and the other is not.
 */
function mergeImports(lines: string[]): string {
  const simple = /^import (type )?\{([^}]+)\} from "([^"]+)";$/;
  const groups = new Map<string, { typeOnly: boolean; module: string; names: string[] }>();
  const verbatim: string[] = [];

  for (const line of lines.flatMap((entry) => entry.split("\n"))) {
    const trimmed = line.trim();
    if (trimmed === "") continue;

    const match = simple.exec(trimmed);
    if (!match) {
      verbatim.push(trimmed);
      continue;
    }

    const typeOnly = match[1] !== undefined;
    const module = match[3] as string;
    const key = `${typeOnly ? "type " : ""}${module}`;
    const group = groups.get(key) ?? { typeOnly, module, names: [] };
    for (const name of (match[2] as string).split(",")) {
      const trimmedName = name.trim();
      if (trimmedName !== "" && !group.names.includes(trimmedName)) group.names.push(trimmedName);
    }
    groups.set(key, group);
  }

  const merged = [...groups.values()].map(
    (group) =>
      `import ${group.typeOnly ? "type " : ""}{ ${group.names.join(", ")} } from "${group.module}";`,
  );
  return [...verbatim, ...merged].join("\n");
}

/**
 * Copies one layer, minus its merged files and its fragments.
 *
 * `*.fragment` files are pieces of other files rather than files
 * (`env.fragment` becomes `.dev.vars.example`, the `config.*` ones become
 * parts of `heyo-crm.config.ts`). Everything else is copied as it is,
 * including files that replace one the template already wrote.
 */
async function copyLayer(
  source: string,
  destination: string,
  placeholders: Record<string, string>,
): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => !mergedFiles.includes(entry.name) && !entry.name.endsWith(".fragment"))
      .map((entry) =>
        copyTemplate(join(source, entry.name), join(destination, entry.name), placeholders),
      ),
  );
}

async function installDependencies(
  projectPath: string,
  packageManager: CreateOptions["packageManager"],
): Promise<void> {
  const command = packageManagerInstallCommand(packageManager);
  const [executable, ...rest] = command as [string, ...string[]];
  await new Promise<void>((resolveInstall, rejectInstall) => {
    const child = spawn(executable, rest, { cwd: projectPath, stdio: "inherit" });
    child.once("error", rejectInstall);
    child.once("close", (exitCode) => {
      if (exitCode === 0) {
        resolveInstall();
        return;
      }
      rejectInstall(new Error(`Dependency installation failed with ${command.join(" ")}.`));
    });
  });
}
