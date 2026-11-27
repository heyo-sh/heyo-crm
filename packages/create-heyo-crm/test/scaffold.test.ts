import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nextSteps, parseArguments } from "../src/index";
import { scaffoldProject, unsupportedOptionError } from "../src/scaffold";
import { mergePackageJson, replacePlaceholders } from "../src/utils";
import { packageManagers, type CreateOptions } from "../src/types";

/**
 * The generator, from the outside.
 *
 * What has to be true is narrow and checkable: the project mounts the CRM
 * from exactly one file, the layers land in the right order, every script
 * the README promises exists, and nothing in the output still contains a
 * placeholder. Installing dependencies is the one thing not exercised here
 * — that is what `bun run example smoke` does, against real tarballs and a
 * real dev server.
 */
describe("the generator", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "create-heyo-crm-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const create = async (overrides: Partial<CreateOptions> = {}): Promise<string> => {
    const options: CreateOptions = {
      projectName: "my-crm",
      packageManager: "npm",
      install: false,
      cwd: directory,
      ...overrides,
    };
    const { projectPath } = await scaffoldProject(options);
    return projectPath;
  };

  const read = (path: string): Promise<string> => readFile(path, "utf8");
  const exists = async (path: string): Promise<boolean> =>
    stat(path).then(
      () => true,
      () => false,
    );

  test("writes a project whose CRM is mounted from one file", async () => {
    const project = await create();

    const mount = join(project, "app/routes/api.heyo-crm.$.ts");
    expect(await exists(mount)).toBe(true);
    const source = await read(mount);
    expect(source).toContain("@heyo-sh/heyo-crm/react-router");
    expect(source).toContain("crmHandler(crm)");
    // Built inside the loader, never at module scope.
    expect(source).not.toMatch(/^export const \{ loader, action \}/m);

    const routes = await read(join(project, "app/routes.ts"));
    expect(routes).toContain('route("api/heyo-crm/*"');
    expect(routes).toContain('index("routes/home.tsx")');
    expect(await read(join(project, "app/routes/home.tsx"))).toContain(
      'redirect("/api/heyo-crm/admin")',
    );
  });

  test("ships every script the README promises", async () => {
    const project = await create();
    const manifest = JSON.parse(await read(join(project, "package.json"))) as {
      name: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(manifest.name).toBe("my-crm");
    expect(manifest.scripts).toMatchObject({
      dev: "heyo-crm migrate && react-router dev",
      build: "react-router build",
      start: "react-router build && wrangler dev",
      typecheck: "react-router typegen && tsc --noEmit",
      "db:migrate": "heyo-crm migrate",
      "db:migrate:remote": "wrangler d1 migrations apply DB --remote",
      "db:status": "heyo-crm status",
      seed: "heyo-crm seed",
      deploy: "react-router build && wrangler deploy",
      "cf-typegen": "wrangler types",
    });
    expect(manifest.dependencies["@heyo-sh/heyo-crm"]).toBe("latest");
    expect(manifest.dependencies["@heyo-sh/heyo-crm-admin"]).toBe("latest");
    // The deployment layer's dev dependencies joined the framework's.
    expect(manifest.devDependencies.wrangler).toBeDefined();
    expect(manifest.devDependencies["@cloudflare/vite-plugin"]).toBeDefined();
    expect(manifest.devDependencies["@react-router/dev"]).toBeDefined();
  });

  test("assembles one configuration file from the layers' fragments", async () => {
    const project = await create();
    const config = await read(join(project, "heyo-crm.config.ts"));
    expect(config).toContain("heyoCrm({");
    expect(config).toContain("const database: DatabaseAdapterFactory");
    expect(config).toContain("async function workerEnv()");
    expect(config).toContain("const files = ");
    expect(config).toContain("const queue = ");
    expect(config).toContain('title: "my-crm"');
    expect(config).toContain("adminAssets()");
    expect(config).toContain("crmUsers({");
    expect(config).toContain("HEYO_D1_REMOTE");
    expect(config).not.toContain("{{");
    // Imports from one module are merged into one statement.
    expect(config.match(/from "@heyo-sh\/heyo-crm\/types"/g)?.length).toBe(1);

    for (const stray of (await readdir(project)).filter((name) => name.endsWith(".fragment"))) {
      throw new Error(`fragment leaked into the project: ${stray}`);
    }
  });

  test("merges wrangler.json across the deployment and the database", async () => {
    const project = await create();
    const wrangler = JSON.parse(await read(join(project, "wrangler.json"))) as Record<
      string,
      unknown
    >;
    expect(wrangler.name).toBe("my-crm");
    expect(wrangler.main).toBe("./workers/app.ts");
    expect(wrangler.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(wrangler.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "my-crm",
        database_id: "local",
        migrations_dir: "migrations",
      },
    ]);
    expect(wrangler.r2_buckets).toEqual([{ binding: "FILES", bucket_name: "my-crm-files" }]);
    const queues = wrangler.queues as {
      producers: { binding: string; queue: string }[];
      consumers: { queue: string; dead_letter_queue: string }[];
    };
    expect(queues.producers).toEqual([{ binding: "JOBS", queue: "my-crm-jobs" }]);
    expect(queues.consumers[0]?.queue).toBe("my-crm-jobs");
    expect(queues.consumers[0]?.dead_letter_queue).toBe("my-crm-jobs-dlq");
    // Every minute for the outbox, once a day for retention.
    expect((wrangler.triggers as { crons: string[] }).crons).toEqual(["* * * * *", "0 3 * * *"]);

    // A staging environment with resources of its own, merged across the
    // two layers like the top level: bindings are not inherited by an
    // environment in Wrangler, so every one is declared again under a
    // different name, and the production ids are never the fallback.
    const staging = (wrangler.env as { staging: Record<string, unknown> }).staging;
    expect(staging.name).toBe("my-crm-staging");
    expect(staging.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "my-crm-staging",
        database_id: "staging",
        migrations_dir: "migrations",
      },
    ]);
    expect(staging.r2_buckets).toEqual([{ binding: "FILES", bucket_name: "my-crm-staging-files" }]);
    const stagingQueues = staging.queues as {
      producers: { queue: string }[];
      consumers: { queue: string; dead_letter_queue: string }[];
    };
    expect(stagingQueues.producers[0]?.queue).toBe("my-crm-staging-jobs");
    expect(stagingQueues.consumers[0]?.dead_letter_queue).toBe("my-crm-staging-jobs-dlq");
    expect((staging.triggers as { crons: string[] }).crons).toEqual(["* * * * *", "0 3 * * *"]);
    const names = JSON.stringify(staging);
    expect(names).not.toContain('"my-crm-files"');
    expect(names).not.toContain('"my-crm-jobs"');

    const worker = await read(join(project, "workers/app.ts"));
    expect(worker).toContain("crmScheduled(crm");
    expect(worker).toContain("crmQueue(crm)");
    expect(worker).toContain("__heyoCloudflareEnv = env");
  });

  test("ships the engine's migrations, byte for byte", async () => {
    const project = await create();
    const shipped = await read(join(project, "migrations/0000_init.sql"));
    const engine = await read(join(import.meta.dirname, "../../heyo-crm/migrations/0000_init.sql"));
    expect(shipped).toBe(engine);
  });

  test("assembles one .dev.vars.example and renames the shipped gitignore", async () => {
    const project = await create();
    const env = await read(join(project, ".dev.vars.example"));
    expect(env).toContain("APP_ORIGIN=");
    expect(env).toContain("AUTH_SECRET=");
    expect(env).toContain("ENCRYPTION_KEY=");
    expect(env).toContain("# HEYO_D1_REMOTE=1");
    expect(await exists(join(project, "env.fragment"))).toBe(false);

    expect(await exists(join(project, ".gitignore"))).toBe(true);
    expect(await exists(join(project, "gitignore"))).toBe(false);
    const ignored = await read(join(project, ".gitignore"));
    expect(ignored).toContain(".wrangler");
    expect(ignored).toContain(".dev.vars");
    expect(ignored).toContain("!.dev.vars.example");
  });

  test("writes the README and DEPLOYMENT in the reader's package manager, with no placeholder left", async () => {
    for (const packageManager of packageManagers) {
      const project = await create({ projectName: `pm-${packageManager}`, packageManager });
      for (const file of [
        "README.md",
        "DEPLOYMENT.md",
        "heyo-crm.config.ts",
        "package.json",
        "wrangler.json",
        ".dev.vars.example",
        "workers/app.ts",
      ]) {
        const contents = await read(join(project, file));
        expect(`${file}: ${contents}`).not.toContain("{{");
      }
      const readme = await read(join(project, "README.md"));
      const run =
        packageManager === "npm"
          ? "npm run dev"
          : packageManager === "yarn"
            ? "yarn dev"
            : `${packageManager} run dev`;
      expect(readme).toContain(run);
      expect(readme).toContain("Register the first account right away");
      const deployment = await read(join(project, "DEPLOYMENT.md"));
      expect(deployment).toContain("wrangler d1 create pm-");
      expect(deployment).toContain("wrangler secret put ENCRYPTION_KEY");
      expect(deployment).toContain("db:migrate:remote");
      if (packageManager === "yarn") expect(await exists(join(project, ".yarnrc.yml"))).toBe(true);
    }
  });

  test("refuses to overwrite an existing directory", async () => {
    await create();
    await expect(create()).rejects.toThrow(/already exists/);
  });

  test("refuses a name that cannot be a directory, a package and a Worker", async () => {
    await expect(create({ projectName: "My CRM" })).rejects.toThrow(/letters, numbers and hyphens/);
    await expect(create({ projectName: "" })).rejects.toThrow(/Enter a project name/);
  });

  test("the version placeholder takes a tarball path, for the examples harness", async () => {
    const project = await create({ heyoCrmVersion: "file:../heyo-sh-heyo-crm.tgz" });
    const manifest = JSON.parse(await read(join(project, "package.json"))) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies["@heyo-sh/heyo-crm"]).toBe("file:../heyo-sh-heyo-crm.tgz");
  });
});

describe("the command line", () => {
  test("a project name alone skips the prompts", () => {
    const parsed = parseArguments(["acme-crm"]);
    expect(parsed.interactive).toBe(false);
    expect(parsed.options.projectName).toBe("acme-crm");
    expect(parsed.options.install).toBe(true);
  });

  test("no arguments means questions", () => {
    expect(parseArguments([]).interactive).toBe(true);
  });

  test("--package-manager and --no-install are read; --help is honoured", () => {
    const parsed = parseArguments(["x", "--package-manager", "pnpm", "--no-install"]);
    expect(parsed.options.packageManager).toBe("pnpm");
    expect(parsed.options.install).toBe(false);
    expect(parseArguments(["--help"]).showHelp).toBe(true);
    expect(() => parseArguments(["x", "--package-manager", "cargo"])).toThrow(
      /Use one of bun, pnpm, npm, yarn/,
    );
  });

  test("the CMS generator's flags are refused before anything is written, naming the fixed stack", () => {
    expect(() => parseArguments(["x", "--template", "next"])).toThrow(
      "--template next is not an option: Heyo CRM runs on React Router (react-router) only. Drop the flag.",
    );
    expect(() => parseArguments(["x", "--deployment", "vercel"])).toThrow(
      /Cloudflare Workers \(cloudflare\) only/,
    );
    expect(() => parseArguments(["x", "--database", "postgres"])).toThrow(
      /Cloudflare D1 \(d1\) only/,
    );
    expect(() => parseArguments(["x", "--storage", "s3"])).toThrow(/Cloudflare R2 only/);
    expect(() => parseArguments(["x", "--bogus"])).toThrow("Unknown option: --bogus");
    expect(unsupportedOptionError("--template", undefined).message).toContain(
      "--template is not an option",
    );
  });

  test("next steps say what to type, in order, in the reader's package manager", () => {
    const steps = nextSteps({ projectName: "acme", packageManager: "pnpm", install: false });
    expect(steps.split("\n")[0]).toBe("cd acme");
    expect(steps).toContain("pnpm install");
    expect(steps).toContain("pnpm run dev");
    expect(steps).toContain("register the first account");
    expect(nextSteps({ projectName: "acme", packageManager: "npm", install: true })).not.toContain(
      "npm install",
    );
  });
});

describe("utilities", () => {
  test("replacePlaceholders leaves unknown keys alone", () => {
    expect(replacePlaceholders("{{A}} {{B}}", { A: "a" })).toBe("a {{B}}");
  });

  test("mergePackageJson is deep for objects and last-wins for leaves", () => {
    expect(
      mergePackageJson(
        { scripts: { dev: "a", build: "b" }, name: "x" },
        { scripts: { dev: "c" }, name: "y" },
      ),
    ).toEqual({ scripts: { dev: "c", build: "b" }, name: "y" });
  });
});
