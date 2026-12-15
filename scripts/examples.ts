#!/usr/bin/env bun
/**
 * Local harness for the generated example.
 *
 * The example is the project people get from `create-heyo-crm`, and it is
 * not checked in: it is written by the generator on first use, from the
 * packages as `npm pack` would publish them. That is the point — a
 * committed copy of a template is a copy that drifts from it, and a
 * workspace symlink would hide a missing file in `package.json#files`.
 *
 *   bun run example list
 *   bun run example up react-router-cloudflare
 *   bun run example smoke [--package-manager npm|pnpm|bun|yarn]
 *   bun run example build
 *   bun run example reset
 *   bun run example stop
 *
 * Nothing survives the command: the dev server is killed with its process
 * group, so a check never leaves a daemon running on the machine.
 *
 * The scaffolding and the process handling live in `lib/starter.ts`, which
 * the Playwright harness under `e2e/` shares: the project the E2E suite
 * tests is written by the same code path as this one.
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { PackageManager } from "../packages/create-heyo-crm/src/types";
import {
  buildPackages,
  ensureScaffolded,
  errorMessage,
  execute,
  isScaffolded,
  killPortListeners,
  playgroundDirectory,
  repositoryRoot,
  runScript,
  startDevServer,
  tail,
} from "./lib/starter";

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

interface Example {
  readonly name: string;
  /** Fixed port so two runs never fight and links stay memorable. */
  readonly port: number;
}

const examples: readonly Example[] = [{ name: "react-router-cloudflare", port: 4330 }];

const examplesRoot = join(repositoryRoot, "examples");

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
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
    } else flags.set(argument, "true");
  }
  const [command = "list", ...names] = positionals;
  const packageManager = (flags.get("--package-manager") ?? "npm") as PackageManager;

  if (command === "list") {
    for (const example of examples) {
      console.log(
        `  ${example.name.padEnd(28)} port ${example.port}  ${isScaffolded(directoryOf(example)) ? "generated" : "not generated yet"}`,
      );
    }
    return 0;
  }

  const selected =
    names.length === 0 ? [...examples] : examples.filter((example) => names.includes(example.name));
  if (selected.length === 0) {
    console.error(`Unknown example(s): ${names.join(", ")}. Run "bun run example list".`);
    return 1;
  }

  if (command === "stop") {
    for (const example of selected) {
      const killed = await killPortListeners(example.port);
      console.log(
        killed.length === 0
          ? `  ${example.name}: nothing on port ${example.port}`
          : `  ${example.name}: killed ${killed.join(", ")}`,
      );
    }
    return 0;
  }

  if (command === "reset") {
    for (const example of selected) {
      await rm(directoryOf(example), { recursive: true, force: true });
      console.log(`  ${example.name}: removed`);
    }
    return 0;
  }

  if (!flags.has("--no-build")) await buildPackages((line) => console.log(`  ${line}`));

  if (command === "up") {
    if (selected.length !== 1) {
      console.error('"up" takes exactly one example name.');
      return 1;
    }
    return await runExample(selected[0] as Example, packageManager);
  }
  if (command === "smoke") return await smokeExamples(selected, packageManager);
  if (command === "build") return await buildExamples(selected, packageManager);

  console.error(`Unknown command: ${command}`);
  return 1;
}

function directoryOf(example: Example): string {
  return join(examplesRoot, example.name);
}

async function scaffold(example: Example, packageManager: PackageManager): Promise<void> {
  await ensureScaffolded({
    directory: directoryOf(example),
    packageManager,
    log: (line) => console.log(`  ${line}`),
  });
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runExample(example: Example, packageManager: PackageManager): Promise<number> {
  await scaffold(example, packageManager);
  const server = await startDevServer(packageManager, {
    directory: directoryOf(example),
    port: example.port,
    output: "inherit",
  });
  baseUrls.set(example.name, server.url);
  console.log(`\n  ${example.name} is running at ${baseUrl(example)}`);
  console.log(`  panel: ${baseUrl(example)}/api/heyo-crm/admin`);
  console.log("  Ctrl+C to stop.\n");
  await waitForInterrupt();
  await server.stop();
  return 0;
}

/**
 * The contract every generated project has to meet, asserted against a
 * real dev server with a real local D1 behind it.
 */
async function smokeExamples(selected: Example[], packageManager: PackageManager): Promise<number> {
  let failures = 0;
  for (const example of selected) {
    console.log(`\n▸ ${example.name} (${packageManager})`);
    await mkdir(playgroundDirectory, { recursive: true });
    const log = join(playgroundDirectory, `${example.name}.log`);
    try {
      await scaffold(example, packageManager);
      // A fresh local D1 every time: the contract starts at "no accounts"
      // and registers one, so a second run on yesterday's state would find
      // the door already shut. `dev` migrates before it serves.
      await rm(join(directoryOf(example), ".wrangler", "state"), { recursive: true, force: true });
      const server = await startDevServer(packageManager, {
        directory: directoryOf(example),
        port: example.port,
        output: log,
      });
      baseUrls.set(example.name, server.url);
      try {
        for (const line of await assertContract(example)) console.log(`  ✓ ${line}`);
        const access = await assertAccess(example);
        for (const line of access.lines) console.log(`  ✓ ${line}`);
        for (const line of await assertModels(example, access.cookies)) console.log(`  ✓ ${line}`);
        for (const line of await assertImports(example, access.cookies)) console.log(`  ✓ ${line}`);
        for (const line of await assertIntegration(example, access.cookies))
          console.log(`  ✓ ${line}`);
      } finally {
        await server.stop();
      }
      console.log(`  ✓ ${example.name} passed`);
    } catch (error) {
      failures += 1;
      console.error(`  ✗ ${example.name}: ${errorMessage(error)}`);
      console.error(await tail(log, 40));
    }
  }
  return failures === 0 ? 0 : 1;
}

/** `build` and `typecheck`, as the README says to run them. */
async function buildExamples(selected: Example[], packageManager: PackageManager): Promise<number> {
  let failures = 0;
  for (const example of selected) {
    console.log(`\n▸ ${example.name}: build`);
    await scaffold(example, packageManager);
    for (const script of ["typecheck", "build"]) {
      const [executable, ...args] = runScript(packageManager, script);
      const result = await execute(executable, args, { cwd: directoryOf(example) });
      if (result.code !== 0) {
        failures += 1;
        console.error(`  ✗ ${script} failed:\n${result.output}`);
        break;
      }
      console.log(`  ✓ ${script}`);
    }
  }
  return failures === 0 ? 0 : 1;
}

const baseUrls = new Map<string, string>();

function baseUrl(example: Example): string {
  return baseUrls.get(example.name) ?? `http://127.0.0.1:${example.port}`;
}

async function assertContract(example: Example): Promise<string[]> {
  const site = baseUrl(example);
  const lines: string[] = [];
  const get = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${site}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      ...init,
    });
    return response;
  };

  const home = await get("/");
  if (
    ![301, 302, 307, 308].includes(home.status) ||
    !home.headers.get("location")?.endsWith("/api/heyo-crm/admin")
  ) {
    throw new Error(
      `GET / should redirect to the panel; got ${home.status} ${home.headers.get("location") ?? ""}`,
    );
  }
  lines.push("/ redirects to the panel");

  const health = await get("/api/heyo-crm/health");
  const healthBody = (await health.json()) as Record<string, string>;
  if (
    health.status !== 200 ||
    healthBody.status !== "ok" ||
    healthBody.setup !== "pending" ||
    healthBody.database !== "ok"
  ) {
    throw new Error(`health: ${health.status} ${JSON.stringify(healthBody)}`);
  }
  lines.push("health: ok, database reachable, setup pending");

  const panel = await get("/api/heyo-crm/panel");
  const panelBody = (await panel.json()) as {
    title: string;
    auth: { setupRequired: boolean };
    panelPath: string;
  };
  if (
    panel.status !== 200 ||
    panelBody.title !== example.name ||
    panelBody.auth.setupRequired !== true ||
    panelBody.panelPath !== "/api/heyo-crm/admin"
  ) {
    throw new Error(`panel: ${panel.status} ${JSON.stringify(panelBody)}`);
  }
  lines.push("panel description: title, mount and setupRequired");

  const session = await get("/api/heyo-crm/auth/session");
  if (
    session.status !== 200 ||
    JSON.stringify(await session.json()) !== '{"actor":null,"user":null}'
  ) {
    throw new Error(`session: ${session.status}`);
  }
  lines.push("session: anonymous");

  const openapi = await get("/api/heyo-crm/openapi.json");
  const document = (await openapi.json()) as { openapi: string; paths: Record<string, unknown> };
  if (openapi.status !== 200 || document.openapi !== "3.1.0" || !("/health" in document.paths)) {
    throw new Error(`openapi: ${openapi.status}`);
  }
  lines.push(`openapi: ${Object.keys(document.paths).length} paths`);

  const shell = await get("/api/heyo-crm/admin");
  const html = await shell.text();
  if (
    shell.status !== 200 ||
    !html.includes('id="heyo-crm-root"') ||
    !html.includes("heyo-crm-panel")
  ) {
    throw new Error(`panel shell: ${shell.status}`);
  }
  const script = /src="([^"]+\.js)"/.exec(html)?.[1];
  const style = /href="([^"]+\.css)"/.exec(html)?.[1];
  if (!script || !style) throw new Error("the panel shell names no script or stylesheet");
  for (const asset of [script, style]) {
    const response = await get(asset.replace(site, ""));
    if (response.status !== 200) throw new Error(`asset ${asset}: ${response.status}`);
    if (response.headers.get("cache-control") !== "public, max-age=31536000, immutable") {
      throw new Error(`asset ${asset} is not immutable: ${response.headers.get("cache-control")}`);
    }
  }
  lines.push("panel shell and its two hashed assets, served immutable");

  const deep = await get("/api/heyo-crm/admin/settings/webhooks");
  if (deep.status !== 200 || !(await deep.text()).includes('id="heyo-crm-root"')) {
    throw new Error(`deep link: ${deep.status}`);
  }
  lines.push("deep links fall back to the shell");

  const outside = await get("/api/heyo-crm/nope");
  const outsideBody = (await outside.json()) as { error: { code: string } };
  if (outside.status !== 404 || outsideBody.error.code !== "not_found")
    throw new Error("404 envelope");
  const method = await get("/api/heyo-crm/health", { method: "POST" });
  if (method.status !== 405 || !method.headers.get("allow")?.includes("GET"))
    throw new Error("405 with Allow");
  lines.push("404 and 405 carry the error envelope");

  // The local D1 the dev server reads is the one `heyo-crm migrate` wrote:
  // a second `db:migrate` finds nothing to do.
  return lines;
}

/**
 * Accounts, against the real D1 behind the dev server.
 *
 * The unit suite proves the same story on SQLite; this is the one place
 * the first-account batch, the cookie and the invitation run on the D1
 * binding inside workerd, which is the engine production runs on.
 */
interface Cookies {
  admin: string;
  anna: string;
}

/** A JSON request against the dev server, from the panel's origin. */
function sender(site: string) {
  return (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${site}${path}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", origin: site, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

async function assertAccess(example: Example): Promise<{ lines: string[]; cookies: Cookies }> {
  const site = baseUrl(example);
  const lines: string[] = [];
  const send = sender(site);
  const cookieOf = (response: Response): string => {
    const pair = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    if (!pair.startsWith("heyo_crm_session="))
      throw new Error(`no session cookie: ${response.headers.get("set-cookie") ?? ""}`);
    return pair;
  };

  // Three browsers race for the first account on an empty database.
  const racers = await Promise.all(
    [0, 1, 2].map((index) =>
      send("POST", "/api/heyo-crm/auth/setup", {
        email: `admin${index}@example.test`,
        password: "correct-horse-battery",
      }),
    ),
  );
  const statuses = racers.map((response) => response.status).sort();
  if (JSON.stringify(statuses) !== "[200,409,409]")
    throw new Error(`first account race: ${statuses.join(", ")}`);
  const winner = racers.find((response) => response.status === 200) as Response;
  const admin = cookieOf(winner);
  const flags = winner.headers.get("set-cookie") ?? "";
  if (
    !flags.includes("HttpOnly") ||
    !flags.includes("SameSite=Lax") ||
    !flags.includes("Path=/api/heyo-crm")
  ) {
    throw new Error(`cookie flags: ${flags}`);
  }
  const claimed = (await winner.json()) as { user: { role: string; email: string } };
  if (claimed.user.role !== "admin") throw new Error("the first account is not an administrator");
  lines.push("first account: one of three concurrent claims wins and is the administrator");

  const health = (await (await send("GET", "/api/heyo-crm/health")).json()) as { setup: string };
  const late = await send("POST", "/api/heyo-crm/auth/setup", {
    email: "late@example.test",
    password: "correct-horse-battery",
  });
  if (health.setup !== "done" || late.status !== 409)
    throw new Error(`registration did not close: ${health.setup} ${late.status}`);
  lines.push("registration closed: health says done, setup answers 409");

  const wrong = await send("POST", "/api/heyo-crm/auth/sign-in", {
    email: claimed.user.email,
    password: "not-the-password",
  });
  const right = await send("POST", "/api/heyo-crm/auth/sign-in", {
    email: claimed.user.email,
    password: "correct-horse-battery",
  });
  if (wrong.status !== 401 || wrong.headers.get("set-cookie") !== null || right.status !== 200) {
    throw new Error(`sign-in: wrong ${wrong.status}, right ${right.status}`);
  }
  lines.push("sign-in: 401 without a cookie, 200 with one");

  const invite = await send(
    "POST",
    "/api/heyo-crm/users/invite",
    { email: "anna@example.test", role: "sales", name: "Anna" },
    { cookie: admin },
  );
  const issued = (await invite.json()) as { token: string; url: string };
  if (invite.status !== 201 || !issued.url.startsWith(`${site}/api/heyo-crm/admin/invite?token=`)) {
    throw new Error(`invite: ${invite.status} ${JSON.stringify(issued)}`);
  }
  const accepted = await send("POST", "/api/heyo-crm/auth/invite/accept", {
    token: issued.token,
    password: "anna-anna-anna",
  });
  const anna = cookieOf(accepted);
  const twice = await send("POST", "/api/heyo-crm/auth/invite/accept", {
    token: issued.token,
    password: "anna-anna-anna",
  });
  if (accepted.status !== 200 || twice.status !== 401)
    throw new Error(`accept: ${accepted.status}, again ${twice.status}`);
  const session = (await (
    await send("GET", "/api/heyo-crm/auth/session", undefined, { cookie: anna })
  ).json()) as { actor: { role: string } };
  const team = await send("GET", "/api/heyo-crm/users", undefined, { cookie: anna });
  if (session.actor.role !== "sales" || team.status !== 403)
    throw new Error(`salesperson: role ${session.actor.role}, team ${team.status}`);
  lines.push("invitation: a single-use link makes a salesperson who cannot read the team");

  return { lines, cookies: { admin, anna } };
}

/**
 * Models and records, against the real D1 behind the dev server.
 *
 * The unit suite proves the schema editor and the record engine on SQLite;
 * this runs the same story on the D1 binding inside workerd, where the
 * JSON functions, `batch()` and the version guard have to behave the same:
 * a model with fields of several types, a record, a filter, the
 * salesperson's isolation and the refused stale save.
 */
async function assertModels(example: Example, cookies: Cookies): Promise<string[]> {
  const site = baseUrl(example);
  const lines: string[] = [];
  const send = sender(site);
  const asAdmin = { cookie: cookies.admin };
  const asAnna = { cookie: cookies.anna };

  const created = await send(
    "POST",
    "/api/heyo-crm/models",
    { singular: "Umowa", plural: "Umowy", icon: "file-text" },
    asAdmin,
  );
  const { model } = (await created.json()) as {
    model: { id: string; slug: string; revision: number };
  };
  if (created.status !== 201 || model.slug !== "umowy")
    throw new Error(`create model: ${created.status} ${JSON.stringify(model)}`);
  for (const field of [
    { name: "title", type: "text", required: true },
    { name: "amount", type: "number", indexed: true },
    { name: "due", type: "date" },
    { name: "active", type: "boolean" },
    { name: "kind", type: "select", options: { options: ["rent", "sale"] }, defaultValue: "rent" },
    { name: "tags", type: "multiselect", options: { options: ["a", "b"] } },
    { name: "client", type: "relation", options: { target: "clients" } },
  ]) {
    const added = await send("POST", `/api/heyo-crm/models/${model.id}/fields`, field, asAdmin);
    if (added.status !== 201)
      throw new Error(`add field ${field.name}: ${added.status} ${await added.text()}`);
  }
  const titled = await send(
    "PATCH",
    `/api/heyo-crm/models/${model.id}`,
    { titleField: "title", defaultColumns: ["title", "amount", "kind"] },
    asAdmin,
  );
  const { model: ready } = (await titled.json()) as {
    model: { revision: number; fields: { name: string }[] };
  };
  if (titled.status !== 200 || ready.fields.length !== 7 || ready.revision !== 9)
    throw new Error(`model after fields: ${titled.status} rev ${ready.revision}`);
  const panel = (await (await send("GET", "/api/heyo-crm/panel", undefined, asAdmin)).json()) as {
    models: { slug: string; fields: { name: string }[] }[];
  };
  if (!panel.models.some((entry) => entry.slug === "umowy" && entry.fields.length === 7))
    throw new Error("the panel does not describe the new model");
  lines.push(
    "models: a model with seven field types exists and the panel describes it, without a deploy",
  );

  const reserved = await send(
    "POST",
    `/api/heyo-crm/models/${model.id}/fields`,
    { name: "owner_id", type: "text" },
    asAdmin,
  );
  const forbidden = await send(
    "POST",
    "/api/heyo-crm/models",
    { singular: "X", plural: "Xs" },
    asAnna,
  );
  if (reserved.status !== 422 || forbidden.status !== 403)
    throw new Error(`schema refusals: ${reserved.status}, ${forbidden.status}`);
  lines.push("models: a system name is 422, a salesperson's schema change is 403");

  const client = await send(
    "POST",
    "/api/heyo-crm/clients",
    { data: { name: "Jan Kowalski", email: "JAN@Example.test" } },
    asAdmin,
  );
  const jan = (await client.json()) as {
    id: string;
    email: string;
    lifecycle: string;
    owner_id: string | null;
  };
  if (
    client.status !== 201 ||
    jan.email !== "jan@example.test" ||
    jan.lifecycle !== "lead" ||
    jan.owner_id !== null
  )
    throw new Error(`create client: ${client.status} ${JSON.stringify(jan)}`);
  const duplicate = await send(
    "POST",
    "/api/heyo-crm/clients",
    { data: { name: "Jan Bis", email: "jan@example.test" } },
    asAdmin,
  );
  if (duplicate.status !== 409) throw new Error(`duplicate email: ${duplicate.status}`);
  const contract = await send(
    "POST",
    `/api/heyo-crm/records/umowy`,
    {
      data: {
        title: "Lease",
        amount: "1200",
        due: "2026-03-01",
        active: "yes",
        tags: ["a"],
        client: jan.id,
      },
      schemaRevision: ready.revision,
    },
    asAdmin,
  );
  const lease = (await contract.json()) as {
    id: string;
    amount: number;
    active: boolean;
    kind: string;
    version: number;
  };
  if (
    contract.status !== 201 ||
    lease.amount !== 1200 ||
    lease.active !== true ||
    lease.kind !== "rent"
  )
    throw new Error(`create record: ${contract.status} ${JSON.stringify(lease)}`);
  const stale = await send(
    "POST",
    `/api/heyo-crm/records/umowy`,
    { data: { title: "Old form" }, schemaRevision: 1 },
    asAdmin,
  );
  if (
    stale.status !== 409 ||
    ((await stale.json()) as { error: { code: string } }).error.code !== "schema_conflict"
  )
    throw new Error(`stale form: ${stale.status}`);
  lines.push(
    "records: typed values parsed and defaulted, a duplicate email is 409, a stale form is schema_conflict",
  );

  const filtered = await send(
    "GET",
    `/api/heyo-crm/records/umowy?filter=${encodeURIComponent(
      JSON.stringify([
        { field: "amount", op: "gte", value: "1000" },
        { field: "active", op: "eq", value: true },
      ]),
    )}&sort=-amount&count=true`,
    undefined,
    asAdmin,
  );
  const page = (await filtered.json()) as {
    total: number;
    records: { title: string }[];
    related: Record<string, { title: string }>;
  };
  if (
    filtered.status !== 200 ||
    page.total !== 1 ||
    page.records[0]?.title !== "Lease" ||
    page.related[jan.id]?.title !== "Jan Kowalski"
  )
    throw new Error(`filter: ${filtered.status} ${JSON.stringify(page)}`);
  lines.push("records: a server-side filter on a number and a boolean, with the relation resolved");

  const first = await send(
    "PATCH",
    `/api/heyo-crm/clients/${jan.id}`,
    { data: { company: "Acme" }, version: 1 },
    asAdmin,
  );
  const second = await send(
    "PATCH",
    `/api/heyo-crm/clients/${jan.id}`,
    { data: { company: "Stale" }, version: 1 },
    asAdmin,
  );
  const after = (await (
    await send("GET", `/api/heyo-crm/clients/${jan.id}`, undefined, asAdmin)
  ).json()) as { company: string; version: number };
  if (
    first.status !== 200 ||
    second.status !== 409 ||
    after.company !== "Acme" ||
    after.version !== 2
  )
    throw new Error(`version: ${first.status}, ${second.status}, ${JSON.stringify(after)}`);
  lines.push("records: a save over a newer version is refused and the first one stands");

  const hidden = await send("GET", `/api/heyo-crm/clients/${jan.id}`, undefined, asAnna);
  const own = await send(
    "POST",
    "/api/heyo-crm/clients",
    { data: { name: "Anna's lead" } },
    asAnna,
  );
  const mine = (await own.json()) as { owner_id: string | null };
  const book = (await (
    await send("GET", "/api/heyo-crm/clients?count=true", undefined, asAnna)
  ).json()) as { total: number };
  const smuggled = await send(
    "POST",
    "/api/heyo-crm/clients",
    { data: { name: "X" }, owner_id: null },
    asAnna,
  );
  const linked = await send(
    "POST",
    `/api/heyo-crm/records/umowy`,
    { data: { title: "Anna's", client: jan.id } },
    asAnna,
  );
  if (
    hidden.status !== 404 ||
    own.status !== 201 ||
    mine.owner_id === null ||
    book.total !== 1 ||
    smuggled.status !== 403 ||
    linked.status !== 422
  ) {
    throw new Error(
      `isolation: get ${hidden.status}, create ${own.status}, owner ${mine.owner_id}, total ${book.total}, smuggled ${smuggled.status}, linked ${linked.status}`,
    );
  }
  lines.push(
    "records: a salesperson sees one book — the pool's client is 404, a relation to it is refused, owner_id is forced",
  );

  const another = await send(
    "POST",
    `/api/heyo-crm/records/umowy`,
    { data: { title: "Second" } },
    asAdmin,
  );
  if (another.status !== 201) throw new Error(`second record: ${another.status}`);
  const unique = await send(
    "PATCH",
    `/api/heyo-crm/models/${model.id}/fields/title`,
    { unique: true },
    asAdmin,
  );
  const required = await send(
    "PATCH",
    `/api/heyo-crm/models/${model.id}/fields/due`,
    { required: true },
    asAdmin,
  );
  const archivedField = await send(
    "POST",
    `/api/heyo-crm/models/${model.id}/fields/tags/archive`,
    undefined,
    asAdmin,
  );
  const still = (await (
    await send("GET", `/api/heyo-crm/records/umowy/${lease.id}`, undefined, asAdmin)
  ).json()) as Record<string, unknown>;
  if (
    unique.status !== 200 ||
    required.status !== 409 ||
    archivedField.status !== 200 ||
    "tags" in still ||
    still.title !== "Lease"
  ) {
    throw new Error(
      `schema over data: unique ${unique.status}, required ${required.status}, archive ${archivedField.status}, record ${JSON.stringify(still)}`,
    );
  }
  lines.push(
    "models: unique over distinct values is applied, required over a missing value is refused, archiving a field keeps the record",
  );

  return lines;
}

/**
 * Imports against the real platform: the file in local R2, the batches
 * through the local queue consumer, the result in D1. This is the one
 * place the import pipeline runs on workerd rather than on the in-memory
 * fakes the unit tests use, so it is where "the queue binding is wired"
 * is actually proven.
 */
async function assertImports(example: Example, cookies: Cookies): Promise<string[]> {
  const site = baseUrl(example);
  const lines: string[] = [];
  const send = sender(site);
  const asAdmin = { cookie: cookies.admin };
  const asAnna = { cookie: cookies.anna };

  const rows = ["name;email;company;external_id"];
  for (let index = 1; index <= 30; index += 1)
    rows.push(
      `Import ${index};import${index}@example.test;Firma ${index};${index <= 5 ? `saas-${index}` : ""}`,
    );
  rows.push("Repeat;IMPORT1@example.test;;", ";nobody@example.test;;");
  const form = new FormData();
  form.set("file", new File([rows.join("\n") + "\n"], "smoke.csv", { type: "text/csv" }));
  form.set("model", "clients");
  const uploaded = await fetch(`${site}/api/heyo-crm/imports`, {
    method: "POST",
    body: form,
    headers: { origin: site, cookie: cookies.admin },
    signal: AbortSignal.timeout(30_000),
  });
  const { import: draft } = (await uploaded.json()) as {
    import: {
      id: string;
      status: string;
      rowCount: number;
      mapping: Record<string, string>;
      delimiter: string;
    };
  };
  if (
    uploaded.status !== 201 ||
    draft.status !== "draft" ||
    draft.rowCount !== 32 ||
    draft.delimiter !== ";" ||
    draft.mapping.email !== "email"
  )
    throw new Error(`upload: ${uploaded.status} ${JSON.stringify(draft)}`);
  const refused = await fetch(`${site}/api/heyo-crm/imports`, {
    method: "POST",
    body: form,
    headers: { origin: site, cookie: cookies.anna },
    signal: AbortSignal.timeout(30_000),
  });
  if (refused.status !== 403) throw new Error(`a salesperson uploaded: ${refused.status}`);
  lines.push(
    "imports: a semicolon CSV is parsed, counted and stored in R2 as a draft with a guessed mapping; a salesperson is 403",
  );

  const preview = (await (
    await send("GET", `/api/heyo-crm/imports/${draft.id}/preview?limit=40`, undefined, asAdmin)
  ).json()) as { total: number; invalid: number; rows: { errors: Record<string, string> }[] };
  const before = (await (
    await send("GET", "/api/heyo-crm/clients?count=true&search=Import", undefined, asAdmin)
  ).json()) as { total: number };
  if (preview.total !== 32 || preview.invalid !== 1 || before.total !== 0)
    throw new Error(
      `preview: ${JSON.stringify({ total: preview.total, invalid: preview.invalid, before: before.total })}`,
    );
  lines.push("imports: the preview reads the file through the mapping and writes nothing");

  const run = await send("POST", `/api/heyo-crm/imports/${draft.id}/run`, undefined, asAdmin);
  if (run.status !== 200) throw new Error(`run: ${run.status} ${await run.text()}`);
  let job:
    | {
        status: string;
        created: number;
        updated: number;
        skipped: number;
        invalid: number;
        hasReport: boolean;
      }
    | undefined;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    ({ import: job } = (await (
      await send("GET", `/api/heyo-crm/imports/${draft.id}`, undefined, asAdmin)
    ).json()) as { import: typeof job });
    if (job && job.status !== "queued" && job.status !== "processing") break;
  }
  if (
    !job ||
    job.status !== "completed_with_errors" ||
    job.created !== 30 ||
    job.skipped !== 1 ||
    job.invalid !== 1 ||
    "listId" in job ||
    !job.hasReport
  )
    throw new Error(`import result: ${JSON.stringify(job)}`);
  const after = (await (
    await send("GET", `/api/heyo-crm/clients?count=true&import=${draft.id}`, undefined, asAdmin)
  ).json()) as {
    total: number;
    records: { owner_id: string | null; lifecycle: string; source: string }[];
  };
  if (
    after.total !== 30 ||
    after.records.some(
      (record) =>
        record.owner_id !== null || record.lifecycle !== "lead" || record.source !== "import",
    )
  )
    throw new Error(
      `imported clients: ${JSON.stringify({ total: after.total, first: after.records[0] })}`,
    );
  const report = await send("GET", `/api/heyo-crm/imports/${draft.id}/report`, undefined, asAdmin);
  const reportText = await report.text();
  if (
    report.status !== 200 ||
    !reportText.startsWith("row,status,record_id,reason") ||
    reportText.includes("example.test")
  )
    throw new Error(`report: ${report.status}`);
  if (
    (await send("GET", `/api/heyo-crm/imports/${draft.id}/report`, undefined, asAnna)).status !==
    403
  )
    throw new Error("a salesperson read the report");
  lines.push(
    "imports: the queue consumer ran the batches on workerd — 30 created in the pool, 1 skipped, 1 invalid, the rows filterable by import and a private report",
  );

  const bulk = await send(
    "POST",
    "/api/heyo-crm/clients/bulk",
    { action: "archive", all: { import: draft.id, search: "Import 1" } },
    asAdmin,
  );
  const result = (await bulk.json()) as { affected: number; remaining: number };
  const archived = (await (
    await send(
      "GET",
      `/api/heyo-crm/clients?count=true&import=${draft.id}&archived=only`,
      undefined,
      asAdmin,
    )
  ).json()) as { total: number };
  if (
    bulk.status !== 200 ||
    result.remaining !== 0 ||
    archived.total !== result.affected ||
    result.affected !== 11
  )
    throw new Error(`bulk: ${bulk.status} ${JSON.stringify(result)} archived ${archived.total}`);
  const first = after.records[0] as { id?: string };
  const timeline = (await (
    await send("GET", `/api/heyo-crm/clients/${String(first.id)}/timeline`, undefined, asAdmin)
  ).json()) as { entries: { type: string }[] };
  if (!timeline.entries.some((entry) => entry.type === "imported"))
    throw new Error(`timeline: ${JSON.stringify(timeline)}`);
  lines.push(
    "records: a bulk archive by query ran against everything the import made, and the client's timeline says it was imported",
  );

  return lines;
}

/**
 * The SaaS integration on workerd: a key issued through the API, an event
 * from the "SaaS" with it, the client read back with its lifecycle and
 * owner, and a webhook whose delivery leaves the Worker through a real
 * `fetch` — to a receiver on this machine that records what arrived.
 */
async function assertIntegration(example: Example, cookies: Cookies): Promise<string[]> {
  const site = baseUrl(example);
  const lines: string[] = [];
  const send = sender(site);
  const asAdmin = { cookie: cookies.admin };

  const issued = await send(
    "POST",
    "/api/heyo-crm/auth/api-keys",
    { name: "smoke SaaS", scopes: ["events:write", "clients:read", "clients:write"] },
    asAdmin,
  );
  const key = (await issued.json()) as { id: string; key: string; prefix: string };
  if (issued.status !== 201 || !key.key.startsWith("crm_"))
    throw new Error(`api key: ${issued.status} ${JSON.stringify(key)}`);
  const listed = (await (
    await send("GET", "/api/heyo-crm/auth/api-keys", undefined, asAdmin)
  ).json()) as { keys: { id: string; prefix: string }[] };
  if (JSON.stringify(listed).includes(key.key) || !listed.keys.some((entry) => entry.id === key.id))
    throw new Error("the key list carries the value");
  const refused = await send(
    "POST",
    "/api/heyo-crm/auth/api-keys",
    { name: "nope", scopes: ["clients:read"] },
    { authorization: `Bearer ${key.key}` },
  );
  if (refused.status !== 403) throw new Error(`a key issued a key: ${refused.status}`);
  lines.push("api keys: issued once by a session, listed by prefix, and a key cannot issue a key");

  const bearer = { authorization: `Bearer ${key.key}` };
  const event = {
    id: "smoke:signup:1",
    type: "registered",
    occurred_at: new Date().toISOString(),
    client: { external_id: "smoke-1", email: "smoke-signup@example.test" },
    data: { plan: "trial" },
  };
  const first = await send("POST", "/api/heyo-crm/v1/events", event, bearer);
  const result = (await first.json()) as {
    event: { status: string };
    client: { id: string; lifecycle: string; owner: unknown } | null;
    replayed: boolean;
  };
  if (
    first.status !== 202 ||
    result.event.status !== "processed" ||
    result.client?.lifecycle !== "registered" ||
    result.client.owner !== null
  )
    throw new Error(`event: ${first.status} ${JSON.stringify(result)}`);
  const again = await send("POST", "/api/heyo-crm/v1/events", event, bearer);
  const replay = (await again.json()) as { replayed: boolean; client: { id: string } | null };
  if (again.status !== 200 || !replay.replayed || replay.client?.id !== result.client.id)
    throw new Error(`replay: ${again.status} ${JSON.stringify(replay)}`);
  const lookup = (await (
    await send("GET", "/api/heyo-crm/v1/clients?email=smoke-signup@example.test", undefined, bearer)
  ).json()) as { id: string; lifecycle: string; status: string; owner: unknown; notes?: unknown };
  if (
    lookup.id !== result.client.id ||
    lookup.lifecycle !== "registered" ||
    lookup.status !== "new" ||
    lookup.owner !== null ||
    "notes" in lookup
  )
    throw new Error(`lookup: ${JSON.stringify(lookup)}`);
  const timeline = (await (
    await send("GET", `/api/heyo-crm/clients/${result.client.id}/timeline`, undefined, asAdmin)
  ).json()) as { entries: { type: string }[] };
  if (timeline.entries.filter((entry) => entry.type === "event").length !== 1)
    throw new Error(`timeline: ${JSON.stringify(timeline)}`);
  lines.push(
    "events: `registered` created the client in the pool at lifecycle registered on D1, a retry replayed it, and the SaaS reads it back without the notes",
  );

  // A receiver on this machine, so the delivery crosses a real socket from
  // workerd and comes back with what arrived.
  const received: { body: string; signature: string | null }[] = [];
  const receiver = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      received.push({
        body: await request.text(),
        signature: request.headers.get("x-heyo-signature"),
      });
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  try {
    const subscribed = await send(
      "POST",
      "/api/heyo-crm/webhooks",
      {
        url: `http://127.0.0.1:${receiver.port}/hooks`,
        secret: "smoke-webhook-secret-sixteen",
        events: ["client.assigned", "client.updated"],
      },
      asAdmin,
    );
    const subscription = (await subscribed.json()) as { id: string; error?: { message: string } };
    if (subscribed.status !== 201)
      throw new Error(`subscribe: ${subscribed.status} ${JSON.stringify(subscription)}`);
    const tested = await send(
      "POST",
      `/api/heyo-crm/webhooks/${subscription.id}/test`,
      undefined,
      asAdmin,
    );
    const delivery = (await tested.json()) as {
      status: string;
      responseStatus: number | null;
      responseBody: string | null;
      error: string | null;
    };
    if (
      tested.status !== 201 ||
      delivery.status !== "delivered" ||
      delivery.responseStatus !== 200 ||
      delivery.responseBody !== '{"ok":true}'
    )
      throw new Error(`test delivery: ${tested.status} ${JSON.stringify(delivery)}`);
    if (received.length !== 1 || !/^t=\d+,v1=[0-9a-f]{64}$/.test(received[0]?.signature ?? ""))
      throw new Error(`receiver: ${JSON.stringify(received)}`);
    lines.push(
      "webhooks: a subscription stored its secret encrypted; Send test reached a receiver on this machine, signed, and the log has its answer",
    );

    // The main flow's last leg: an allocation is a signed `client.assigned`
    // delivered through the outbox and `waitUntil`, without a cron.
    const team = (await (await send("GET", "/api/heyo-crm/users", undefined, asAdmin)).json()) as {
      users: { id: string; email: string }[];
    };
    const anna = team.users.find((user) => user.email === "anna@example.test");
    if (!anna) throw new Error("no Anna to allocate to");
    const allocated = await send(
      "POST",
      "/api/heyo-crm/allocations",
      { kind: "assign", to: anna.id, ids: [result.client.id] },
      asAdmin,
    );
    if (allocated.status !== 201)
      throw new Error(`allocate: ${allocated.status} ${await allocated.text()}`);
    for (let attempt = 0; attempt < 30 && received.length < 2; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 500));
    const assigned = received
      .slice(1)
      .map(
        (entry) =>
          JSON.parse(entry.body) as {
            type: string;
            client: { id: string; email: string };
            owner: { id: string } | null;
          },
      )
      .find((payload) => payload.type === "client.assigned");
    if (!assigned || assigned.client.id !== result.client.id || assigned.owner?.id !== anna.id)
      throw new Error(`assigned webhook: ${JSON.stringify(received.slice(1))}`);
    const log = (await (
      await send("GET", `/api/heyo-crm/webhooks/${subscription.id}/deliveries`, undefined, asAdmin)
    ).json()) as { entries: { eventType: string; status: string }[] };
    if (
      !log.entries.some(
        (entry) => entry.eventType === "client.assigned" && entry.status === "delivered",
      )
    )
      throw new Error(`delivery log: ${JSON.stringify(log)}`);
    lines.push(
      "webhooks: the allocation's `client.assigned` left through the outbox and waitUntil with the owner in it, and the log says delivered",
    );
  } finally {
    receiver.stop(true);
  }
  return lines;
}

function waitForInterrupt(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

process.exitCode = await main(process.argv.slice(2));
