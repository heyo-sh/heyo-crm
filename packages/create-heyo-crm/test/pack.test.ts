import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * What `npm pack` ships, for the three packages.
 *
 * The examples and the E2E suite install from tarballs precisely so that a
 * file missing from `package.json#files` fails loudly; this is the cheap
 * version of the same question, asked on every `bun test`: the migrations
 * are in the engine's tarball, the layers are in the generator's, and
 * `npm pack --dry-run` agrees with `files`.
 */
const packages = join(import.meta.dirname, "..", "..");

async function manifest(name: string): Promise<{
  files: string[];
  name: string;
  version: string;
  peerDependencies?: Record<string, string>;
}> {
  return JSON.parse(await readFile(join(packages, name, "package.json"), "utf8")) as never;
}

async function packed(name: string): Promise<string[]> {
  const result = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: join(packages, name),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  const [report] = JSON.parse(result.stdout.toString()) as [{ files: { path: string }[] }];
  return report.files.map((file) => file.path);
}

describe("the published tarballs", () => {
  test("the engine ships its migrations beside dist", async () => {
    const engine = await manifest("heyo-crm");
    expect(engine.files).toEqual(
      expect.arrayContaining(["dist", "migrations", "LICENSE", "README.md"]),
    );
    const files = await packed("heyo-crm");
    expect(files).toContain("migrations/0000_init.sql");
    expect(files).toContain("package.json");
    expect(files.some((file) => file.startsWith("src/"))).toBe(false);
    expect(files.some((file) => file.startsWith("test/"))).toBe(false);
  });

  test("the generator ships every layer the scaffold reads", async () => {
    const generator = await manifest("create-heyo-crm");
    expect(generator.files).toEqual(
      expect.arrayContaining(["dist", "templates", "deployments", "databases"]),
    );
    const files = await packed("create-heyo-crm");
    for (const file of [
      "templates/react-router/heyo-crm.config.ts",
      "templates/react-router/app/routes/api.heyo-crm.$.ts",
      "templates/react-router/gitignore",
      "databases/d1/config.database.fragment",
      "databases/d1/migrations/0000_init.sql",
      "databases/d1/wrangler.json",
      "deployments/cloudflare/react-router/wrangler.json",
      "deployments/cloudflare/react-router/workers/app.ts",
      "deployments/cloudflare/react-router/DEPLOYMENT.md",
    ]) {
      expect(files, file).toContain(file);
    }
  });

  test("the panel is a peer of the engine at the exact version it was built against", async () => {
    const panel = await manifest("heyo-crm-admin");
    const engine = await manifest("heyo-crm");
    expect(panel.files).toEqual(expect.arrayContaining(["dist", "LICENSE", "README.md"]));
    expect(panel.peerDependencies?.["@heyo-sh/heyo-crm"]).toBe(engine.version);
    expect(panel.version).toBe(engine.version);
  });
});
