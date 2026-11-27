import type { Page } from "@playwright/test";

import { until, type Api } from "./api";

/**
 * The CSV fixtures of the E2E contract, generated deterministically.
 *
 * `prefix` namespaces every email and external id, so two scenarios that
 * both import "250 clients" never collide on the installation they share
 * and every count a scenario asserts is scoped to its own import (`?import=`
 * on the table, `scope.import` on an allocation). The shapes are the
 * contract's:
 *
 * - `clients250`: 250 distinct clients with unique emails; the first 50
 *   have an `external_id`. `company` is "Alpha" for 120 of them and "Beta"
 *   for 130, which is the filter E2E-10 allocates through.
 * - `clients262`: the 250 above, then 8 repeats of their emails spelled
 *   with other cases and spaces, then 4 rows the model refuses — in skip
 *   mode exactly 250 created / 0 updated / 8 skipped / 4 invalid.
 * - `clientsUpdate`: known emails with a new company and no owner column.
 * - `semicolonBom`: a BOM, semicolons, Polish letters, a comma inside a
 *   quoted name, an escaped quote and a newline inside a cell.
 */
export interface ImportJob {
  id: string;
  status: string;
  rowCount: number;
  hasReport: boolean;
  hasFile: boolean;
  checkpoint: number;
  created: number;
  updated: number;
  skipped: number;
  invalid: number;
  error: string | null;
  mapping: Record<string, string>;
  columns: string[];
  delimiter: string;
  schemaRevision: number;
}

export const header = "name,email,phone,company,external_id";

export function clientRow(prefix: string, index: number): string {
  const n = String(index).padStart(3, "0");
  const external = index <= 50 ? `${prefix}-saas-${n}` : "";
  const company = index <= 120 ? "Alpha" : "Beta";
  return `Client ${prefix} ${n},${prefix}-${n}@example.test,+48 600 ${n} ${n},${company},${external}`;
}

export function clients250(prefix: string): string {
  const rows = [header];
  for (let index = 1; index <= 250; index += 1) rows.push(clientRow(prefix, index));
  return `${rows.join("\n")}\n`;
}

export function clients262(prefix: string): string {
  const rows = clients250(prefix).trimEnd().split("\n");
  // Eight repeats of emails above, spelled differently: a duplicate hides
  // behind case and whitespace only until the engine normalises it.
  for (let index = 1; index <= 8; index += 1) {
    const n = String(index * 7).padStart(3, "0");
    const spelled =
      index % 2 === 0
        ? ` ${prefix.toUpperCase()}-${n}@EXAMPLE.TEST `
        : `${prefix}-${n}@Example.Test`;
    rows.push(`Repeat ${n},${spelled},,Alpha,`);
  }
  // Four rows the model refuses: no name (required), an email that is not
  // one, a date-shaped value where a phone goes is fine, so a second bad
  // email and a second missing name instead.
  rows.push(`,${prefix}-noname-1@example.test,,Alpha,`);
  rows.push(`Bad Email One,not-an-email,,Alpha,`);
  rows.push(`,${prefix}-noname-2@example.test,,Beta,`);
  rows.push(`Bad Email Two,also@not@an@email,,Beta,`);
  return `${rows.join("\n")}\n`;
}

/** `clients-update.csv`: emails the installation knows, a new company, no owner column. */
export function clientsUpdate(rows: { email: string; company: string; name: string }[]): string {
  return `${["email,company,name", ...rows.map((row) => `${row.email},${row.company},${row.name}`)].join("\n")}\n`;
}

export function semicolonBom(prefix: string): string {
  const lines = [
    "name;email;company;notes",
    `"Żółć, Gęślą i Jaźń";${prefix}-zolc@example.test;"Firma ""Łódź"" Sp. z o.o.";"Pierwsza linia\nDruga linia"`,
    `Łukasz Śmiały;${prefix}-lukasz@example.test;Źródło;Notatka`,
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/** The report's columns, after the engine neutralises formula cells. */
export function csvCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}

// ---------------------------------------------------------------------------
// Through the API
// ---------------------------------------------------------------------------

/**
 * Uploads, maps, runs and waits: the whole wizard without a browser, for
 * the scenarios whose subject is what comes after the import. The browser
 * path is `importThroughPanel` below and is what E2E-06 exercises.
 */
export async function importCsv(
  api: Api,
  options: {
    csv: string;
    fileName: string;
    model?: string;
    mapping?: Record<string, string>;
    policy?:
      | { duplicates: "skip" }
      | {
          duplicates: "update";
          matchField: string;
          create?: boolean;
          emptyCells?: "keep" | "clear";
        };
  },
): Promise<ImportJob> {
  const uploaded = await api.upload<{ import: ImportJob }>("/imports", {
    model: options.model ?? "clients",
    file: {
      name: options.fileName,
      mimeType: "text/csv",
      buffer: Buffer.from(options.csv, "utf8"),
    },
  });
  if (uploaded.status !== 201) throw new Error(`upload: ${uploaded.status} ${uploaded.text}`);
  const draft = uploaded.body.import;
  if (options.mapping || options.policy) {
    const patched = await api.patch(`/imports/${draft.id}`, {
      ...(options.mapping ? { mapping: options.mapping } : {}),
      ...(options.policy ? { policy: options.policy } : {}),
    });
    if (patched.status !== 200) throw new Error(`mapping: ${patched.status} ${patched.text}`);
  }
  const run = await api.post(`/imports/${draft.id}/run`);
  if (run.status !== 200) throw new Error(`run: ${run.status} ${run.text}`);
  return waitForImport(api, draft.id);
}

export async function waitForImport(api: Api, id: string, timeoutMs = 120_000): Promise<ImportJob> {
  return until(
    async () => {
      const answer = await api.get<{ import: ImportJob }>(`/imports/${id}`);
      const job = answer.body.import;
      return job.status !== "queued" && job.status !== "processing" && job.status !== "draft"
        ? job
        : undefined;
    },
    { timeoutMs, every: 1_000, what: `import ${id} to finish` },
  );
}

// ---------------------------------------------------------------------------
// Through the panel
// ---------------------------------------------------------------------------

/**
 * Clients → Import → the file → the wizard → Run import.
 *
 * Returns on the result screen, whatever the result is; the caller reads
 * the four numbers. The mapping the engine guesses from the header is
 * accepted unless `remap` changes one, which it does by the column's
 * select (`Field for <column>`).
 */
export async function importThroughPanel(
  page: Page,
  options: {
    csv: string;
    fileName: string;
    remap?: Record<string, string>;
    policy?: "skip" | "update";
    matchBy?: string;
  },
): Promise<string> {
  await page.goto("/api/heyo-crm/admin/clients");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await page.waitForURL(/\/clients\/import$/);
  await page.getByText("Drop a CSV here").first().waitFor();
  await page.locator('input[type="file"]').setInputFiles({
    name: options.fileName,
    mimeType: "text/csv",
    buffer: Buffer.from(options.csv, "utf8"),
  });
  await page.waitForURL(/\/clients\/import\/imp_[A-Za-z0-9]+/);
  const id = /\/import\/(imp_[A-Za-z0-9]+)/.exec(page.url())?.[1] as string;
  await page.getByText("1 · Columns to fields").waitFor();

  for (const [column, field] of Object.entries(options.remap ?? {})) {
    await page.getByRole("combobox", { name: `Field for ${column}` }).click();
    await page.getByRole("option", { name: field, exact: true }).click();
  }
  if (options.policy === "update") {
    await page.getByRole("radio", { name: /Overwrite them/ }).check();
    if (options.matchBy) {
      await page.getByRole("combobox", { name: "Match by" }).click();
      await page.getByRole("option", { name: options.matchBy, exact: true }).click();
    }
  }
  const save = page.getByRole("button", { name: "Save mapping" });
  if (await save.isEnabled()) {
    await save.click();
    await page.getByText("unsaved mapping").waitFor({ state: "hidden" });
  }
  await page.getByRole("button", { name: "Run import" }).click();
  await page.getByText(/Import started/).waitFor();
  return id;
}

/** The result screen's four numbers, read once the job has finished. */
export async function waitForResultScreen(page: Page, api: Api, id: string): Promise<ImportJob> {
  const job = await waitForImport(api, id);
  await page.goto(`/api/heyo-crm/admin/clients/import/${id}`);
  await page.getByText("Created").first().waitFor();
  return job;
}
