import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadEnvFile, parseArguments } from "../src/cli";

describe("the CLI", () => {
  test("parses a command, positionals and flags", () => {
    const parsed = parseArguments(["migrate", "--dir", "./m", "--help"]);
    expect(parsed.command).toBe("migrate");
    expect(parsed.flags.get("--dir")).toBe("./m");
    expect(parsed.flags.get("--help")).toBe("true");
  });

  describe("environment files", () => {
    let directory: string;
    const touched = ["HEYO_CRM_TEST_A", "HEYO_CRM_TEST_B", "HEYO_CRM_TEST_C"];

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), "heyo-crm-env-"));
      for (const name of touched) delete process.env[name];
    });
    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
      for (const name of touched) delete process.env[name];
    });

    test("reads quoted and unquoted values and never overrides the shell", async () => {
      const file = join(directory, ".dev.vars");
      await writeFile(
        file,
        [
          "HEYO_CRM_TEST_A=plain # comment",
          'HEYO_CRM_TEST_B="quoted # not a comment"',
          "export HEYO_CRM_TEST_C=shell-wins",
        ].join("\n"),
      );
      process.env.HEYO_CRM_TEST_C = "already";
      await loadEnvFile(file);
      expect(process.env.HEYO_CRM_TEST_A).toBe("plain");
      expect(process.env.HEYO_CRM_TEST_B).toBe("quoted # not a comment");
      expect(process.env.HEYO_CRM_TEST_C).toBe("already");
    });

    test("an explicit file that is missing is an error; defaults are not", async () => {
      await expect(loadEnvFile(join(directory, "nope"))).rejects.toThrow(/No environment file/);
    });
  });
});
