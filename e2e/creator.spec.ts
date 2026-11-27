import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, storageStatePath, test } from "./helpers/accounts";
import { panelPath } from "./helpers/api";
import { execute } from "../scripts/lib/starter";

/**
 * E2E-01 — the installer and the first run.
 *
 * The project the harness is running was written by the *packed*
 * `create-heyo-crm` with `--package-manager npm --no-install`, installed
 * from the packed engine and panel, type-checked, built and started: that
 * much is proven by every other file in this suite. What is left to check
 * is the shape of what was written, the generator's refusals — in a
 * scratch directory, with the same packed `bin` — and that the panel's
 * register screen hydrates without an error in the console. The matrix of
 * package managers is CI's (`bun run example smoke --package-manager …`).
 */
test.describe("E2E-01 — the installer", () => {
  test("the generated project has the files the README promises, no placeholder, and ignores its secrets and state", async ({
    harness,
  }) => {
    const root = harness.directory;
    for (const file of [
      "heyo-crm.config.ts",
      "app/routes/api.heyo-crm.$.ts",
      "app/routes/home.tsx",
      "workers/app.ts",
      "wrangler.json",
      "migrations/0000_init.sql",
      ".dev.vars.example",
      ".gitignore",
      "README.md",
      "DEPLOYMENT.md",
      "package.json",
      "react-router.config.ts",
      "vite.config.ts",
      "tsconfig.json",
    ]) {
      expect(existsSync(join(root, file)), file).toBe(true);
    }

    // No `{{PLACEHOLDER}}` survived anywhere the generator wrote.
    const written: string[] = [];
    const visit = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        if (["node_modules", ".wrangler", "build", ".react-router"].includes(entry)) continue;
        const path = join(directory, entry);
        if (statSync(path).isDirectory()) visit(path);
        else written.push(path);
      }
    };
    visit(root);
    for (const file of written) {
      if (/\.(ts|tsx|json|md|example|sql)$/.test(file) || file.endsWith(".gitignore")) {
        expect(readFileSync(file, "utf8"), file).not.toMatch(/\{\{[A-Z_]+\}\}/);
      }
    }

    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    for (const script of [
      "dev",
      "build",
      "start",
      "typecheck",
      "db:migrate",
      "db:migrate:remote",
      "db:status",
      "seed",
      "deploy",
      "cf-typegen",
    ]) {
      expect(manifest.scripts, script).toHaveProperty(script);
    }
    expect(manifest.scripts.dev).not.toContain("remote");
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const forbidden of ["next", "astro", "@vercel/node", "vercel", "@sveltejs/kit", "nuxt"]) {
      expect(dependencies, forbidden).not.toHaveProperty(forbidden);
    }
    // npm was chosen, and nothing in the project needs Bun to run.
    expect(JSON.stringify(manifest.scripts)).not.toContain("bun ");
    expect(existsSync(join(root, "bun.lock"))).toBe(false);

    const gitignore = readFileSync(join(root, ".gitignore"), "utf8");
    for (const line of [".dev.vars", ".wrangler", "node_modules", "build", ".env"]) {
      expect(gitignore.split("\n").map((entry) => entry.trim())).toContain(line);
    }
    const wrangler = JSON.parse(readFileSync(join(root, "wrangler.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(wrangler).toMatchObject({ name: "heyo-crm-e2e", main: "./workers/app.ts" });
    expect(JSON.stringify(wrangler)).toContain('"binding":"DB"');
    expect(JSON.stringify(wrangler)).toContain('"binding":"FILES"');
    expect(JSON.stringify(wrangler)).toContain('"binding":"JOBS"');
    expect(JSON.stringify(wrangler)).toContain("dead_letter_queue");
    expect(JSON.stringify(wrangler)).toContain("crons");
    // A staging environment, declared with its own resources.
    expect(wrangler).toHaveProperty(["env", "staging", "d1_databases"]);
  });

  test("the packed generator refuses an existing directory, a path in the name, an unknown flag and another stack, without writing a file", async ({
    harness,
  }) => {
    const scratch = await mkdtemp(join(tmpdir(), "heyo-crm-creator-"));
    try {
      const run = (args: string[]) =>
        execute("node", [harness.generatorBin, ...args, "--no-install"], {
          cwd: scratch,
          env: { CI: "1" },
        });
      const before = () => readdirSync(scratch).sort();

      const first = await run(["taken", "--package-manager", "npm"]);
      expect(first.code).toBe(0);
      expect(existsSync(join(scratch, "taken", "package.json"))).toBe(true);
      const snapshot = JSON.stringify(readdirSync(join(scratch, "taken")).sort());

      const again = await run(["taken", "--package-manager", "npm"]);
      expect(again.code).not.toBe(0);
      expect(again.output).toMatch(/Directory already exists/);
      expect(JSON.stringify(readdirSync(join(scratch, "taken")).sort())).toBe(snapshot);

      const listing = before();
      for (const [name, pattern] of [
        ["../escape", /letters, numbers and hyphens/],
        ["nested/path", /letters, numbers and hyphens/],
        ["Has Spaces", /letters, numbers and hyphens/],
      ] as const) {
        const refused = await run([name, "--package-manager", "npm"]);
        expect(refused.code, name).not.toBe(0);
        expect(refused.output, name).toMatch(pattern);
        expect(before(), name).toEqual(listing);
      }
      const flag = await run(["flagged", "--bogus"]);
      expect(flag.code).not.toBe(0);
      expect(flag.output).toContain("Unknown option: --bogus");
      const stack = await run(["other-stack", "--template", "next"]);
      expect(stack.code).not.toBe(0);
      expect(stack.output).toContain("React Router");
      const hosting = await run(["other-host", "--deployment", "vercel"]);
      expect(hosting.code).not.toBe(0);
      expect(hosting.output).toContain("Cloudflare Workers");
      expect(before()).toEqual(listing);

      const help = await execute("node", [harness.generatorBin, "--help"], { cwd: scratch });
      expect(help.code).toBe(0);
      expect(help.output).toContain("--package-manager");
      expect(help.output).toContain("--no-install");
      expect(help.output).toMatch(/React Router/);
      expect(help.output).toMatch(/Cloudflare/);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("the panel hydrates without a console error: the register screen on the empty installation, the clients table on the shared one", async ({
    freshPage,
    browser,
    harness,
  }) => {
    const errors: string[] = [];
    const fresh = await freshPage();
    fresh.on("console", (message) => {
      if (message.type() === "error") errors.push(`fresh: ${message.text()}`);
    });
    fresh.on("pageerror", (error) => errors.push(`fresh: ${error.message}`));
    await fresh.goto("/");
    await expect(fresh).toHaveURL(/\/api\/heyo-crm\/admin(\/register)?$/);
    await expect(
      fresh.getByRole("button", { name: /Create the administrator|Sign in/ }),
    ).toBeVisible();

    const context = await browser.newContext({
      baseURL: harness.mainUrl,
      storageState: storageStatePath("admin"),
    });
    const page = await context.newPage();
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(`main: ${message.text()}`);
    });
    page.on("pageerror", (error) => errors.push(`main: ${error.message}`));
    await page.goto(`${panelPath}/clients`);
    await expect(page.getByRole("table")).toBeVisible();
    await page.goto(`${panelPath}/settings/webhooks`);
    await expect(page.getByRole("button", { name: "Subscribe receiver" })).toBeVisible();
    await context.close();
    expect(errors).toEqual([]);
  });
});
