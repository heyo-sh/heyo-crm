#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as p from "@clack/prompts";

import { detectPackageManager, packageManagerRunCommand } from "./package-manager";
import { projectNameError } from "./project-name";
import { scaffoldProject, STACK, unsupportedOptionError } from "./scaffold";
import { packageManagers, type CreateOptions, type PackageManager } from "./types";

export { scaffoldProject, STACK, unsupportedOptionError } from "./scaffold";
export {
  detectPackageManager,
  packageManagerField,
  packageManagerRunCommand,
} from "./package-manager";
export { mergePackageJson, replacePlaceholders } from "./utils";
export type * from "./types";

/**
 * `create-heyo-crm`: three questions, one stack.
 *
 * Name, package manager, install or not. There is no framework, deployment or
 * database question because those are decided once for everybody — React Router
 * in framework mode on Cloudflare Workers with D1, R2 and Queues — and a prompt
 * with one option is a prompt that teaches the reader nothing.
 */
const USAGE = `Usage: create-heyo-crm [project-name]
  --package-manager <bun|pnpm|npm|yarn>
  --no-install

The stack is fixed: React Router (framework mode) on Cloudflare Workers,
with D1 for data, R2 for import files and Queues for import processing.
Node 22.18+ or Bun runs the generated project; Bun is not required.`;

const PACKAGE_MANAGER_OPTIONS = [
  { value: "bun", label: "bun" },
  { value: "pnpm", label: "pnpm" },
  { value: "npm", label: "npm" },
  { value: "yarn", label: "yarn" },
];

if (isMainModule()) {
  run(process.argv.slice(2)).catch((error: unknown) => {
    p.log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

function isMainModule(): boolean {
  const entryPoint = process.argv[1];
  if (!entryPoint) return false;
  try {
    return realpathSync(entryPoint) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

export async function run(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseArguments(argv);
  if (parsed.showHelp) {
    p.note(USAGE, "@heyo-sh/create-heyo-crm");
    return;
  }

  const options = parsed.interactive ? await askQuestions(parsed.options) : parsed.options;

  const spinner = p.spinner();
  spinner.start("Creating your Heyo CRM project");
  try {
    await scaffoldProject(options);
  } catch (error) {
    spinner.stop("Unable to create the project");
    throw error;
  }
  spinner.stop("Your CRM is ready");

  p.note(nextSteps(options), "Next steps");
  p.outro("Register the first account right after `dev` starts — it becomes the administrator.");
}

/**
 * What to type next, in the order it has to be typed.
 *
 * `dev` applies the local migrations itself, so the first command after
 * install is the dev server. The one thing a reader cannot guess is
 * spelled out in the outro: the first account registered is the admin, and
 * registration closes behind it.
 */
export function nextSteps(options: CreateOptions): string {
  const run = (script: string): string => packageManagerRunCommand(options.packageManager, script);
  const lines = [`cd ${options.projectName}`];
  if (!options.install) lines.push(`${options.packageManager} install`);
  lines.push(`${run("dev")}                 # migrates the local D1, then starts the dev server`);
  lines.push("open http://localhost:5173/   # redirects to the panel; register the first account");
  return lines.join("\n");
}

export function parseArguments(argv: string[]): {
  options: CreateOptions;
  interactive: boolean;
  showHelp: boolean;
} {
  const detected = detectPackageManager();
  const options: CreateOptions = { projectName: "", packageManager: detected.name, install: true };
  let explicit = false;
  let showHelp = false;

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index] as string;
    if (!value.startsWith("-")) {
      options.projectName ||= value;
      continue;
    }
    explicit = true;
    if (value === "--package-manager") {
      options.packageManager = readEnum(argv[++index], packageManagers, "package manager");
    } else if (value === "--no-install") {
      options.install = false;
    } else if (value === "--install") {
      options.install = true;
    } else if (value === "--help" || value === "-h") {
      showHelp = true;
    } else {
      // Refused before anything is written, naming the one value we have.
      throw unsupportedOptionError(value, argv[index + 1]);
    }
  }

  return { options, interactive: !explicit && !options.projectName, showHelp };
}

async function askQuestions(defaults: CreateOptions): Promise<CreateOptions> {
  p.intro("Create Heyo CRM");
  p.log.info(
    `React Router · Cloudflare Workers · D1 — ${STACK.template}/${STACK.deployment}/${STACK.database}`,
  );

  const projectName = promptValue(
    await p.text({
      message: "Project name",
      placeholder: "my-crm",
      defaultValue: "my-crm",
      validate: projectNameError,
    }),
  );
  const packageManager = promptValue(
    await p.select<string>({
      message: "Package manager",
      options: PACKAGE_MANAGER_OPTIONS,
      initialValue: defaults.packageManager,
    }),
  ) as PackageManager;
  const install = promptValue(
    await p.confirm({ message: "Install dependencies?", initialValue: true }),
  );

  return { projectName, packageManager, install };
}

function promptValue(value: string | symbol): string;
function promptValue(value: boolean | symbol): boolean;
function promptValue(value: string | boolean | symbol): string | boolean {
  if (typeof value !== "symbol") return value;
  if (p.isCancel(value)) {
    p.cancel("Creation cancelled.");
    process.exit(0);
  }
  throw new Error("Prompt did not return a value.");
}

function readEnum<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  label: string,
): T {
  if (value && allowed.includes(value as T)) return value as T;
  throw new Error(`Use one of ${allowed.join(", ")} for ${label}.`);
}
