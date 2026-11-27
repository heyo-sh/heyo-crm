import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Before anything else: the panel reads `document` while its modules are
// evaluated (the mount point is written into the page by the shell), so the
// DOM has to exist before the first import of the application.
GlobalRegistrator.register({ url: "http://crm.test/api/heyo-crm/admin" });

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { act as actType } from "react";
import type { Root } from "react-dom/client";

import { hashPassword, hashToken, randomToken } from "../../heyo-crm/src/auth/crypto";
import { heyoCrm } from "../../heyo-crm/src/config";
import { sqlite } from "../../heyo-crm/src/db/sqlite";
import type { CrmInstance } from "../../heyo-crm/src/types/instance";
import { encryptSecret } from "../../heyo-crm/src/webhooks/crypto";
import { MemoryFiles, MemoryQueue } from "../../heyo-crm/test/support";
import { findControl } from "./controls";

/**
 * The panel, clicked: the shell, the tables, the forms, the dialogs, the
 * schema editor, imports, allocation and the settings. This suite drives
 * each of them against a real `heyoCrm()` on SQLite and a real
 * `crm.handler` behind `fetch`, with real sessions in the database.
 * Nothing is stubbed.
 */

const database = new Database(":memory:");
const adapter = sqlite(database);
const bucket = new MemoryFiles();
const queue = new MemoryQueue();

let crm: CrmInstance;
let root: Root;
let container: HTMLElement;
let act: typeof actType;
let cookie = "";

const now = Date.now();
const encryptionKey = "panel-test-encryption-key-32-chars!";
const webhookSecret = "whsec_panel_test_secret_value";

beforeAll(async () => {
  ({ act } = await import("react"));
  const { createRoot } = await import("react-dom/client");

  crm = heyoCrm({
    database: () => adapter,
    admin: { path: "/admin", title: "Acme CRM" },
    imports: { files: () => bucket, queue: () => queue },
    integration: { encryptionKey: () => encryptionKey },
  });
  const built = await crm.database();
  const directory = join(import.meta.dirname, "../../heyo-crm/migrations");
  const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
  for (const file of files) {
    await built.applyMigration({
      id: file.replace(/\.sql$/, ""),
      content: await readFile(join(directory, file), "utf8"),
    });
  }

  database.run(
    `INSERT INTO users (id, email, name, role, status, password_hash, last_login_at, created_at, updated_at) VALUES ('usr_owner', 'owner@acme.test', 'Owner', 'admin', 'active', ?, ?, ?, ?)`,
    [await hashPassword("owner-owner-owner"), now, now, now],
  );
  database.run(
    `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('usr_anna', 'anna@acme.test', 'Anna', 'sales', 'active', ?, ?)`,
    [now + 1, now + 1],
  );
  database.run(
    `INSERT INTO api_keys (id, name, prefix, last4, key_hash, scopes, created_at) VALUES ('key_saas', 'production SaaS', 'crm_ab', 'z9q4', 'hash', ?, ?)`,
    [JSON.stringify(["events:write", "clients:read"]), now],
  );
  database.run(
    `INSERT INTO webhooks (id, url, events, secret_encrypted, active, created_at, updated_at) VALUES ('whk_saas', 'https://app.acme.test/hooks/crm', ?, ?, 1, ?, ?)`,
    [
      JSON.stringify(["client.assigned", "client.reassigned"]),
      await encryptSecret(webhookSecret, encryptionKey),
      now,
      now,
    ],
  );
  database.run(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempt, response_status, response_body, created_at) VALUES ('dlv_ok', 'whk_saas', 'evt_1', 'client.assigned', 'delivered', 1, 200, '{"received":true}', ?)`,
    [now],
  );
  database.run(
    `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, status, attempt, error, created_at) VALUES ('dlv_dead', 'whk_saas', 'evt_2', 'client.reassigned', 'failed', 5, 'connection refused', ?)`,
    [now + 1],
  );

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(
      typeof input === "string" || input instanceof URL
        ? new URL(String(input), "http://crm.test").href
        : input,
      init,
    );
    // happy-dom's fetch does not carry the document's cookie jar into a
    // Request handed straight to a handler, so the test's own jar does.
    if (cookie) request.headers.set("cookie", cookie);
    return crm.handler(request);
  }) as typeof fetch;

  document.body.innerHTML =
    '<script type="application/json" id="heyo-crm-panel">' +
    JSON.stringify({
      basePath: "/api/heyo-crm",
      panelPath: "/api/heyo-crm/admin",
      title: "Acme CRM",
    }) +
    "</script>";

  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await signInAs("usr_owner");
});

afterAll(async () => {
  await act(async () => root.unmount());
  await crm.close();
  await GlobalRegistrator.unregister();
});

// ---------------------------------------------------------------------------
// The shell
// ---------------------------------------------------------------------------

describe("the shell", () => {
  test("is the CMS's: the mark, a search button with its chord, the trigger in the bar and not in the rail", async () => {
    await mount("/");

    const sidebar = container.querySelector('[data-slot="sidebar"]');
    expect(sidebar).not.toBeNull();

    const header = sidebar?.querySelector('[data-slot="sidebar-header"]');
    expect(header?.querySelector("svg[role=img]")).not.toBeNull();

    // The search is a button, not an input — there is nothing to type into
    // here — and it carries the shortcut that opens the palette.
    const search = [...(header?.querySelectorAll("button") ?? [])].find((element) =>
      element.textContent?.includes("Search"),
    );
    expect(search).toBeDefined();
    expect(search?.querySelector('[data-slot="kbd-group"]')).not.toBeNull();

    // The collapse control is the page bar's alone.
    expect(sidebar?.querySelector('[data-slot="sidebar-trigger"]')).toBeNull();
    expect(container.querySelector('header [data-slot="sidebar-trigger"]')).not.toBeNull();

    // The bar is twelve units tall, as the CMS's is.
    expect(container.querySelector("header")?.className).toContain("h-12");

    // The account menu sits in the footer with the role on its header.
    expect(
      sidebar?.querySelector('[data-slot="sidebar-footer"] button[aria-label="Account"]'),
    ).not.toBeNull();
  });

  test("⌘K opens the palette with every place the role may go, and choosing one navigates", async () => {
    await mount("/");
    expect(palette()).toBeNull();

    await act(async () => {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
      );
    });
    await settle();

    const open = palette();
    expect(open).not.toBeNull();
    const text = open?.textContent ?? "";
    for (const place of [
      "Home",
      "Clients",
      "Settings",
      "Webhooks",
      "Events",
      "Activity",
      "New client",
      "Change password",
      "Switch to dark mode",
    ]) {
      expect(text).toContain(place);
    }

    // The CMS's groups, in the CMS's order; Settings is a heading over its
    // tabs, not also a row of its own.
    const groups = [...(open?.querySelectorAll('[role="group"]') ?? [])].map((element) =>
      element.firstElementChild?.textContent?.trim(),
    );
    expect(groups).toEqual(["Create", "Data", "Settings", "General"]);
    const rows = [...(open?.querySelectorAll('[role="option"]') ?? [])];
    expect(rows.filter((row) => row.textContent?.trim() === "Settings")).toHaveLength(0);
    // Only the tables carry a path under the name.
    const home = rows.find((row) => row.textContent?.startsWith("Home"));
    expect(home?.textContent?.trim()).toBe("Home");
    const clients = rows.find((row) => row.textContent?.startsWith("Clients"));
    expect(clients?.textContent).toContain("/clients");

    const webhooks = [...(open?.querySelectorAll('[role="option"]') ?? [])].find((element) =>
      element.textContent?.includes("Webhooks"),
    );
    await click(webhooks as HTMLElement);
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/settings/webhooks");
    expect(palette()).toBeNull();
  });

  test("the account menu is the CMS's: the theme, Settings and a destructive sign-out", async () => {
    await mount("/");
    await click(container.querySelector('button[aria-label="Account"]') as HTMLElement);
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((element) =>
      element.textContent?.trim(),
    );
    expect(items).toEqual(["Dark mode", "Settings", "Sign out"]);
    expect(document.querySelector('[data-slot="dropdown"]')?.className).toContain("w-60");
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("admin");
    await pressEscape();
  });

  test("changing your password needs the current one; the refusal stays in the dialog, success closes it and ends the other sessions", async () => {
    await mount("/");
    // A second session of the owner, which the change must end.
    const other = randomToken();
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_other', 'usr_owner', ?, ?, ?)`,
      [await hashToken(other), Date.now() + 60_000, Date.now()],
    );

    await act(async () => {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
      );
    });
    await settle();
    const item = [...(palette()?.querySelectorAll('[role="option"]') ?? [])].find((element) =>
      element.textContent?.includes("Change password"),
    );
    await click(item as HTMLElement);
    expect(palette()).toBeNull();
    expect(dialog()?.textContent).toContain("Change password");

    const field = (label: string) => findControl(dialog() as ParentNode, label) as HTMLElement;
    await typeInto(field("Current password"), "not-the-one-at-all");
    await typeInto(field("New password"), "owner-two-owner-two");
    await typeInto(field("Repeat new password"), "owner-two-owner-tw");
    await click(dialogButton("Change password"));
    expect(dialog()?.textContent).toContain("The two passwords are not the same");

    await typeInto(field("Repeat new password"), "owner-two-owner-two");
    await click(dialogButton("Change password"));
    expect(dialog()).not.toBeNull();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      "current password is not right",
    );

    await typeInto(field("Current password"), "owner-owner-owner");
    await click(dialogButton("Change password"));
    expect(dialog()).toBeNull();
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id = 'ses_other'").get(),
    ).toEqual({ n: 0 });
    // This session survived: the next screen still loads as the owner.
    await mount("/settings/team");
    expect(container.textContent).toContain("owner@acme.test");
  });
});

// ---------------------------------------------------------------------------
// The table and the form
// ---------------------------------------------------------------------------

describe("the clients table", () => {
  test("draws the CMS table — toolbar, uppercase model columns, filters, paging — from the model the engine described", async () => {
    await mount("/clients");
    const text = container.textContent ?? "";

    // The columns come from the model, not from the panel.
    for (const column of ["NAME", "EMAIL", "COMPANY", "STATUS", "LIFECYCLE", "UPDATED"]) {
      expect(text).toContain(column);
    }
    expect(container.querySelector('input[aria-label="Search clients"]')).not.toBeNull();
    expect(button("Filter")).toBeTruthy();
    expect(control("Owner")).toBeTruthy();
    expect(control("Archive")).toBeTruthy();
    expect(button("Previous")).toBeTruthy();
    expect(button("Next")).toBeTruthy();
    expect(button("New client")).toBeTruthy();

    // An empty book, said plainly, with no error.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(text).toContain("No clients yet");

    // An administrator may archive, so the page has a select-all box.
    expect(
      container.querySelector('[role="checkbox"][aria-label="Select every row on this page"]'),
    ).not.toBeNull();
  });

  test("a saved view is a crumb under Clients, with the rule it applies as a hint", async () => {
    await mount("/clients/to-contact");
    const header = container.querySelector("header");
    expect(header?.textContent).toContain("To contact");
    expect(header?.querySelector('[aria-label="About this screen"]')).not.toBeNull();
    expect(container.textContent).toContain("Nothing to contact right now");
  });
});

describe("the record form", () => {
  test("is generated from the model: required marks, read-only badges, the status default", async () => {
    await mount("/clients/new");

    expect(input("Name")).toBeTruthy();
    expect(input("Email")).toBeTruthy();
    expect(input("Notes")?.tagName).toBe("TEXTAREA");

    // Read-only fields are shown disabled, not hidden.
    const lifecycle = control("Lifecycle");
    expect(
      lifecycle.getAttribute("aria-disabled") ?? lifecycle.getAttribute("disabled"),
    ).not.toBeNull();
    expect(container.textContent).toContain("read-only");

    // The default from the model lands in the control.
    expect(control("Status").textContent).toContain("new");

    // The bar: the trail says New, Save is primary and enabled for a create.
    expect(container.querySelector("header")?.textContent).toContain("New");
    expect((button("Save") as unknown as HTMLButtonElement).disabled).toBe(false);
  });

  test("tracks unsaved work both ways and asks before leaving", async () => {
    await mount("/clients/new");
    expect(container.querySelector("header")?.textContent).not.toContain("unsaved");

    await typeInto(input("Name"), "Jan Kowalski");
    expect(container.querySelector("header")?.textContent).toContain("unsaved");

    // Typing and deleting again leaves the field clean, not permanently dirty.
    await typeInto(input("Name"), "");
    expect(container.querySelector("header")?.textContent).not.toContain("unsaved");

    await typeInto(input("Company"), "Acme");
    expect(container.querySelector("header")?.textContent).toContain("unsaved");

    // A click in the sidebar asks in the panel's words, and "Keep editing"
    // keeps the draft and the path.
    await click(link("/api/heyo-crm/admin/clients"));
    expect(dialog()?.textContent).toContain("Leave without saving?");
    expect(dialog()?.textContent).toContain("Unsaved: company");
    await click(dialogButton("Keep editing"));
    expect(dialog()).toBeNull();
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients/new");
    expect((input("Company") as unknown as HTMLInputElement).value).toBe("Acme");

    // "Discard changes" leaves.
    await click(link("/api/heyo-crm/admin/clients"));
    await click(dialogButton("Discard changes"));
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");
  });

  test("a refused save keeps the draft and puts the server's sentence under the field; a good one opens the record", async () => {
    await mount("/clients/new");
    await typeInto(input("Name"), "Jan Kowalski");
    await typeInto(input("Email"), "not-an-address");
    await click(button("Save"));
    // Refused by the engine's validation: the draft stays, the field says why.
    expect((input("Name") as unknown as HTMLInputElement).value).toBe("Jan Kowalski");
    expect(container.querySelector("header")?.textContent).toContain("unsaved");
    expect(container.textContent).toContain("has to be an email address");
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients/new");

    await typeInto(input("Email"), "Jan@Acme.test");
    expect(container.textContent).not.toContain("has to be an email address");
    await click(button("Save"));
    // Created, in the pool, and the panel is on the record now.
    expect(window.location.pathname).toMatch(/\/api\/heyo-crm\/admin\/clients\/rec_/);
    const row = database
      .prepare(
        "SELECT data, owner_id, lifecycle, source FROM records WHERE model_id = 'mdl_clients'",
      )
      .get() as { data: string; owner_id: string | null; lifecycle: string; source: string };
    expect(JSON.parse(row.data)).toMatchObject({
      name: "Jan Kowalski",
      email: "jan@acme.test",
      status: "new",
    });
    expect(row).toMatchObject({ owner_id: null, lifecycle: "lead", source: "panel" });
    // The owner is a field of the details, and nobody is the pool.
    expect(control("Owner").textContent).toContain("Nobody — in the pool");
    // The card is the person: the trail names them, not the record's id,
    // and the details sit in their own pane beside the story.
    expect(container.querySelector("header")?.textContent).toContain("Jan Kowalski");
    expect(container.querySelector("header")?.textContent).not.toContain("rec_");
    expect(container.querySelector("h1")?.textContent).toBe("Jan Kowalski");
    expect(container.querySelector('section[aria-label="Details"]')?.textContent).toContain(
      "Email",
    );

    // The list shows it, and the ⌘K search finds it.
    await mount("/clients");
    expect(container.querySelector("tbody")?.textContent).toContain("Jan Kowalski");
    expect(container.textContent).toContain("1–1 of 1");
  });
});

describe("changing a row in place", () => {
  const jan = () =>
    database
      .prepare("SELECT id, data, version FROM records WHERE json_extract(data, '$.name') = ?")
      .get("Jan Kowalski") as { id: string; data: string; version: number };

  test("a client's status is picked from the row: one choice is the save, and the table stays where it was", async () => {
    await mount("/clients");
    const before = jan();
    // Clients start with the status editable; the lifecycle is the SaaS's and never is.
    // The table's control is the field's own: a select, labelled by the row.
    expect(control("Status of Jan Kowalski").getAttribute("aria-haspopup")).toBe("listbox");
    expect(container.querySelector('[aria-label="Lifecycle of Jan Kowalski"]')).toBeNull();

    await click(control("Status of Jan Kowalski"));
    const choice = (label: string) =>
      [...document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent?.trim() === label,
      ) as HTMLElement;
    expect(choice("new").getAttribute("aria-selected")).toBe("true");
    await click(choice("interested"));

    // Written as the record's own PATCH: the value, a new version, a timeline line.
    const after = jan();
    expect(JSON.parse(after.data).status).toBe("interested");
    expect(after.version).toBe(before.version + 1);
    expect(
      database
        .prepare("SELECT type FROM timeline WHERE record_id = ? ORDER BY created_at DESC, id DESC")
        .get(after.id),
    ).toEqual({ type: "updated" });
    // The row says so without the record being opened.
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");
    expect(control("Status of Jan Kowalski").textContent).toContain("interested");
  });

  test("a stale row is refused, not written over; the page is fetched again with the newer value", async () => {
    await mount("/clients");
    // Somebody else saves while the table is open.
    const { id } = jan();
    const theirs = await fetch(`/api/heyo-crm/clients/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { status: "no-contact" } }),
    });
    expect(theirs.status).toBe(200);
    await click(control("Status of Jan Kowalski"));
    await click(
      [...document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent?.trim() === "declined",
      ) as HTMLElement,
    );
    expect(JSON.parse(jan().data).status).toBe("no-contact");
    expect(control("Status of Jan Kowalski").textContent).toContain("no contact");
  });

  test("an administrator makes a column changeable from the Columns menu; a note is then written from the row", async () => {
    await mount("/clients");
    expect(container.querySelector('[aria-label="Notes of Jan Kowalski"]')).toBeNull();

    // Shown first, then ticked under "Changed in the table".
    await click(control("Columns"));
    const item = (group: string, label: string) => {
      const section = [...document.querySelectorAll('[role="group"]')].find((element) =>
        element.textContent?.includes(group),
      );
      return [...(section?.querySelectorAll('[role="menuitemcheckbox"]') ?? [])].find(
        (element) => element.textContent?.trim() === label,
      ) as HTMLElement;
    };
    await click(item("Columns, for everybody", "Notes"));
    expect(item("Changed in the table", "Status").getAttribute("aria-checked")).toBe("true");
    // The SaaS's columns are shown, never offered as changeable.
    expect(item("Changed in the table", "Lifecycle")).toBeUndefined();
    await click(item("Changed in the table", "Notes"));
    await pressEscape();
    expect(
      JSON.parse(
        (
          database
            .prepare("SELECT editable_columns FROM models WHERE id = 'mdl_clients'")
            .get() as { editable_columns: string }
        ).editable_columns,
      ),
    ).toEqual(["status", "notes"]);

    await click(control("Notes of Jan Kowalski"));
    const popover = document.querySelector('[data-slot="popover"]') as HTMLElement;
    const notes = popover.querySelector('textarea[aria-label="Notes"]') as HTMLElement;
    await typeInto(notes, "Call back after the demo.");
    await click(
      [...popover.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === "Save",
      ) as HTMLElement,
    );
    expect(JSON.parse(jan().data).notes).toBe("Call back after the demo.");
    expect(document.querySelector('[data-slot="popover"]')).toBeNull();
    expect(control("Notes of Jan Kowalski").textContent).toContain("Call back after the demo.");
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");

    // Back as it was, for the suites after this one.
    await crm.models.update(
      "mdl_clients",
      {
        defaultColumns: ["name", "email", "company", "status", "lifecycle", "owner_id"],
        editableColumns: ["status"],
      },
      null,
    );
  });
});

// ---------------------------------------------------------------------------
// The schema editor
// ---------------------------------------------------------------------------

describe("the data model", () => {
  test("a model created in Settings is in the sidebar and has a working form, without a deploy", async () => {
    await mount("/settings/models");
    expect(container.textContent).toContain("Clients");
    expect(container.textContent).toContain("built-in");

    await click(button("New model"));
    expect(dialog()?.textContent).toContain("New model");
    await typeInto(findControl(dialog() as ParentNode, "Singular") as HTMLElement, "Umowa");
    await typeInto(findControl(dialog() as ParentNode, "Plural") as HTMLElement, "Umowy");
    await click(dialogButton("Create model"));

    // Straight into the editor of the new model, with no fields yet.
    expect(window.location.pathname).toMatch(/\/settings\/models\/mdl_/);
    expect(container.textContent).toContain("No fields yet");
    const modelId = window.location.pathname.split("/").at(-1) as string;
    expect(database.prepare("SELECT slug, system FROM models WHERE id = ?").get(modelId)).toEqual({
      slug: "umowy",
      system: 0,
    });
    // And no table was created for it.
    expect(
      database
        .prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE '%umow%'",
        )
        .get(),
    ).toEqual({ n: 0 });

    // A text field, added in place: a row, not a dialog, opened with its
    // label to type and its type to pick from tiles. It asks for nothing
    // else — no API name, no default value.
    const fields = () => container.querySelector('section[aria-label="Fields"]') as HTMLElement;
    const fresh = () => container.querySelector('[data-field-row="new"]') as HTMLElement;
    await click(button("Add field"));
    expect(dialog()).toBeNull();
    expect(fresh()).not.toBeNull();
    expect(fresh().querySelector('button[aria-pressed="true"]')?.textContent).toContain("Text");
    expect(findControl(container, "API name")).toBeNull();
    expect(findControl(container, "Default value")).toBeNull();
    await typeInto(findControl(fresh(), "Label") as HTMLElement, "Tytuł umowy");
    expect(container.textContent).toContain("unsaved");
    await click(button("Save"));
    expect(fresh()).toBeNull();
    expect(container.textContent).not.toContain("unsaved");
    // Saved, the list is a line a field: the label and the type in words —
    // and the name is the key the engine made from the label.
    expect(fields().textContent).toContain("Tytuł umowy");
    expect(fields().textContent).toContain("Text");
    expect(database.prepare("SELECT name FROM fields WHERE model_id = ?").all(modelId)).toEqual([
      { name: "tytul_umowy" },
    ]);

    // A label whose name is a system key is not refused: the engine picks a free name.
    await click(button("Add field"));
    await typeInto(findControl(fresh(), "Label") as HTMLElement, "Owner id");
    await click(button("Save"));
    expect(
      database.prepare("SELECT name FROM fields WHERE model_id = ? ORDER BY position").all(modelId),
    ).toEqual([{ name: "tytul_umowy" }, { name: "owner_id_2" }]);

    // The sidebar has the model now, and its form carries the field.
    expect(container.querySelector('[data-slot="sidebar"]')?.textContent).toContain("Umowy");
    await mount("/m/umowy/new");
    expect(input("Tytuł umowy")).toBeTruthy();
    await typeInto(input("Tytuł umowy"), "Najem lokalu");
    await click(button("Save"));
    expect(window.location.pathname).toMatch(/\/api\/heyo-crm\/admin\/m\/umowy\/rec_/);
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM records WHERE model_id = ?").get(modelId),
    ).toEqual({ n: 1 });

    // The list of the new model draws from the same metadata.
    await mount("/m/umowy");
    expect(container.querySelector("thead")?.textContent).toContain("TYTUŁ UMOWY");
    expect(container.querySelector("tbody")?.textContent).toContain("Najem lokalu");
  });

  test("fields and the model are edited in place; a rule the data cannot take is refused on its row, with the draft kept", async () => {
    const modelId = (
      database.prepare("SELECT id FROM models WHERE slug = 'umowy'").get() as { id: string }
    ).id;
    const fieldId = (
      database
        .prepare("SELECT id FROM fields WHERE model_id = ? AND name = 'tytul_umowy'")
        .get(modelId) as { id: string }
    ).id;
    await mount(`/settings/models/${modelId}`);
    const row = () => container.querySelector(`[data-field-row="${fieldId}"]`) as HTMLElement;
    const pane = () => container.querySelector('section[aria-label="Model"]') as HTMLElement;
    const openRow = () => click(row().querySelector("button[aria-expanded]") as HTMLElement);
    // One column: the model's names above, the field opened in place.
    expect(container.querySelector('section[aria-label="Model"]')?.closest("main")).not.toBeNull();
    expect((findControl(pane(), "Singular") as HTMLInputElement).value).toBe("Umowa");
    await openRow();
    expect((findControl(row(), "Label") as HTMLInputElement).value).toBe("Tytuł umowy");

    // A label and the model's name, in one save; the data is untouched.
    await typeInto(findControl(row(), "Label") as HTMLElement, "Tytuł");
    await typeInto(findControl(pane(), "Singular") as HTMLElement, "Umowa najmu");
    expect(container.textContent).toContain("unsaved");
    await click(button("Save"));
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain("unsaved");
    expect(database.prepare("SELECT label FROM fields WHERE id = ?").get(fieldId)).toEqual({
      label: "Tytuł",
    });
    expect(database.prepare("SELECT singular FROM models WHERE id = ?").get(modelId)).toEqual({
      singular: "Umowa najmu",
    });
    expect(
      JSON.parse(
        (
          database.prepare("SELECT data FROM records WHERE model_id = ?").get(modelId) as {
            data: string;
          }
        ).data,
      ),
    ).toMatchObject({ tytul_umowy: "Najem lokalu" });

    // A second record without a value, then "required" — refused with the count.
    database.run(
      `INSERT INTO records (id, model_id, data, version, created_at, updated_at) VALUES ('rec_blank', ?, '{}', 1, ?, ?)`,
      [modelId, Date.now(), Date.now()],
    );
    await openRow();
    const required = () => row().querySelector('[aria-label="Required"]') as HTMLElement;
    // By its label, the way a person clicks a checkbox with words beside it.
    await click(required().closest("label") as HTMLElement);
    expect(required().getAttribute("aria-checked")).toBe("true");
    await click(button("Save"));
    // Refused: the field is open again, with the sentence in it.
    expect(row().querySelector('[role="alert"]')?.textContent).toContain("1 record has no value");
    expect(database.prepare("SELECT required FROM fields WHERE id = ?").get(fieldId)).toEqual({
      required: 0,
    });
    // The draft is still the draft: the rule is still asked for, and unsaved.
    expect(required().getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("unsaved");

    // And it can be let go of.
    await click(control("Model actions"));
    await click(
      [...document.querySelectorAll('[role="menuitem"]')].find((element) =>
        element.textContent?.includes("Discard changes"),
      ) as HTMLElement,
    );
    expect(container.textContent).not.toContain("unsaved");
    await openRow();
    expect(required().getAttribute("aria-checked")).not.toBe("true");
  });

  test("one column: the icon from its tile, a field added by its type, choices typed as a list, moved and dropped by the keyboard", async () => {
    const modelId = (
      database.prepare("SELECT id FROM models WHERE slug = 'umowy'").get() as { id: string }
    ).id;
    await mount(`/settings/models/${modelId}`);
    const fresh = () => container.querySelector('[data-field-row="new"]') as HTMLElement;
    // Nothing beside the column, and no columns to tick: a table's columns
    // are chosen on the table.
    expect(container.querySelector('[aria-label="Table columns"]')).toBeNull();

    // The icon: the tile beside the name opens the picker.
    await click(container.querySelector('button[aria-label^="Icon of"]') as HTMLElement);
    await click(document.querySelector('[role="radio"][aria-label="star"]') as HTMLElement);
    expect(container.textContent).toContain("unsaved");

    // A select, added in one click by its type and opened; its choices are
    // a list, Enter adding the next.
    await click(container.querySelector('button[aria-label="Add a select field"]') as HTMLElement);
    expect(fresh().querySelector('button[aria-pressed="true"]')?.textContent).toContain("Select");
    await typeInto(findControl(fresh(), "Label") as HTMLElement, "Etap");
    await typeInto(fresh().querySelector('[aria-label="Choice 1"]') as HTMLElement, "Nowa umowa");
    await press(fresh().querySelector('[aria-label="Choice 1"]') as HTMLElement, "Enter");
    await typeInto(fresh().querySelector('[aria-label="Choice 2"]') as HTMLElement, "Podpisana");
    // The value records will store, made from the label, is shown beside it.
    expect(fresh().textContent).toContain("nowa-umowa");

    // A second new field, dropped again by Backspace in its empty label.
    await click(button("Add field"));
    expect(container.querySelectorAll('[data-field-row="new"]')).toHaveLength(2);
    await press(
      findControl(
        container.querySelectorAll('[data-field-row="new"]')[1] as HTMLElement,
        "Label",
      ) as HTMLElement,
      "Backspace",
    );
    expect(container.querySelectorAll('[data-field-row="new"]')).toHaveLength(1);

    // ⌥↑ moves the select above the last saved field.
    await press(fresh(), "ArrowUp", { altKey: true });
    const order = () =>
      [...container.querySelectorAll("[data-field-row]")].map((row) =>
        row.getAttribute("aria-label"),
      );
    expect(order().at(-2)).toBe("Etap");

    await click(button("Save"));
    expect(container.textContent).not.toContain("unsaved");
    expect(database.prepare("SELECT icon FROM models WHERE id = ?").get(modelId)).toEqual({
      icon: "star",
    });
    const etap = database
      .prepare("SELECT type, options FROM fields WHERE model_id = ? AND name = 'etap'")
      .get(modelId) as { type: string; options: string };
    expect(etap.type).toBe("select");
    expect(JSON.parse(etap.options)).toEqual({
      options: [
        { value: "nowa-umowa", label: "Nowa umowa" },
        { value: "podpisana", label: "Podpisana" },
      ],
    });
    const names = (
      database
        .prepare(
          "SELECT name FROM fields WHERE model_id = ? AND archived_at IS NULL ORDER BY position",
        )
        .all(modelId) as { name: string }[]
    ).map((row) => row.name);
    expect(names.at(-2)).toBe("etap");
  });

  test("a table's columns are chosen on the table, by an administrator, for everybody", async () => {
    const modelId = (
      database.prepare("SELECT id FROM models WHERE slug = 'umowy'").get() as { id: string }
    ).id;
    await mount("/m/umowy");
    // No columns chosen yet: the first fields are shown, and say so.
    expect(container.querySelector("thead")?.textContent).toContain("OWNER ID");
    await click(control("Columns"));
    const item = (label: string) =>
      [...document.querySelectorAll('[role="menuitemcheckbox"]')].find(
        (element) => element.textContent?.trim() === label,
      ) as HTMLElement;
    expect(item("Owner id").getAttribute("aria-checked")).toBe("true");
    await click(item("Owner id"));
    expect(
      JSON.parse(
        (
          database.prepare("SELECT default_columns FROM models WHERE id = ?").get(modelId) as {
            default_columns: string;
          }
        ).default_columns,
      ),
    ).toEqual(["tytul_umowy", "etap"]);
    await pressEscape();
    expect(container.querySelector("thead")?.textContent).not.toContain("OWNER ID");
    expect(container.querySelector("thead")?.textContent).toContain("ETAP");
  });
});

// ---------------------------------------------------------------------------
// The Data tree, the bulk bar, imports and the timeline
// ---------------------------------------------------------------------------

describe("the Data tree and the bulk bar", () => {
  test("every model is in one Data tree, Clients first; imports have no place of their own", async () => {
    await mount("/clients");
    const sidebar = container.querySelector('[data-slot="sidebar"]');
    const text = sidebar?.textContent ?? "";
    expect(text).toContain("Data");
    expect(text).not.toContain("Imports");
    const tree = sidebar?.querySelector('[data-slot="sidebar-menu-sub"]');
    const entries = [...(tree?.querySelectorAll("a") ?? [])].map((anchor) =>
      anchor.getAttribute("href"),
    );
    expect(entries[0]).toBe("/api/heyo-crm/admin/clients");
    // The table being shown lights its own row in the tree.
    expect(
      tree?.querySelector('a[href="/api/heyo-crm/admin/clients"]')?.hasAttribute("data-active"),
    ).toBe(true);

    await mount("/imports");
    expect(container.textContent).toContain("Nothing here");
  });

  test("ticking a row offers change and archive; the ticks are not allocated from the bar", async () => {
    await mount("/clients");
    const row = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("Jan Kowalski"),
    );
    await click(row?.querySelector('[role="checkbox"]') as HTMLElement);
    expect(container.textContent).toContain("1");
    expect(container.textContent).toContain("selected");
    expect(button("Archive 1")).toBeTruthy();
    expect(button("Change 1")).toBeTruthy();
    expect(
      [...container.querySelectorAll("button")].some((element) =>
        /^Allocate \d/.test(element.textContent?.trim() ?? ""),
      ),
    ).toBe(false);
    expect(container.querySelector('button[aria-label="More actions"]')).toBeNull();
  });
});

describe("imports", () => {
  let importId: string;

  test("Import on the table opens the upload under the model, the limits said before the drop; the draft opens as the wizard", async () => {
    await mount("/clients");
    await click(button("Import"));
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients/import");
    expect(container.querySelector("header")?.textContent).toContain("Clients");
    expect(container.querySelector("header")?.textContent).toContain("Import");
    expect(container.textContent).toContain("Up to 10mb and 10,000 rows");
    expect(container.querySelector('input[type="file"]')).not.toBeNull();
    // No model to choose: the table it was started from is the model.
    expect(findControl(container, "Model")).toBeNull();

    // The upload itself, as the drop zone would send it.
    const form = new FormData();
    const csv = [
      "Nazwa;E-mail;Firma;Status",
      "Anna Nowak;anna.nowak@example.test;Nowak sp. z o.o.;new",
      "Piotr;PIOTR@example.test;;interested",
      "Bez maila;;;new",
      "Zły;not-an-email;;new",
      "Powtórka;anna.nowak@example.test;;new",
      "",
    ].join("\n");
    form.set("file", new File([csv], "targi.csv"));
    form.set("model", "clients");
    const response = await fetch("/api/heyo-crm/imports", {
      method: "POST",
      body: form,
      headers: { "x-heyo-crm-client": "admin" },
    });
    expect(response.status).toBe(201);
    ({
      import: { id: importId },
    } = (await response.json()) as { import: { id: string } });

    await mount(`/clients/import/${importId}`);
    const text = container.textContent ?? "";
    expect(text).toContain("1 · Columns to fields");
    expect(text).toContain("5 rows");
    expect(container.querySelector("header")?.textContent).toContain("targi.csv");
    // The header guessed "E-mail" and "Status"; "Nazwa" and "Firma" it could not.
    expect(text).toContain("2 of 4 mapped");
    const mappingRow = (column: string) =>
      [...container.querySelectorAll("tbody tr")].find((element) =>
        element.textContent?.startsWith(column),
      )?.textContent ?? "";
    // The select reads as the field's label from the start, not as its name.
    expect(mappingRow("E-mail")).toContain("Email");
    expect(mappingRow("Status")).toContain("Status");
    expect(mappingRow("Nazwa")).toContain("not imported");
    // Which is why the run is held: the name is required.
    expect(text).toContain("Every new client would be invalid");
    expect(text).toContain("name");
    expect(text).toContain("3 · Preview");
    expect(container.textContent).toContain("anna.nowak@example.test");
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients'").get(),
    ).toEqual({ n: 1 });
  });

  test("what happens to existing records is the administrator's: left alone, or overwritten with a match field, empty cells and new rows decided", async () => {
    await mount(`/clients/import/${importId}`);
    const text = () => container.textContent ?? "";
    expect(text()).toContain("2 · Clients that already exist");
    expect(text()).toContain("Leave them as they are");
    expect(text()).toContain("Overwrite them with the file");
    expect(text()).not.toContain("Empty cells");

    const radio = (label: string) =>
      [...container.querySelectorAll('[role="radio"]')].find((element) =>
        element.closest("label")?.textContent?.includes(label),
      ) as HTMLElement;
    await click(radio("Overwrite them with the file"));
    expect(text()).toContain("Match by");
    expect(text()).toContain("Empty cells");
    expect(text()).toContain("Keep the current value");
    expect(text()).toContain("Create new clients from rows that match nothing");
    expect(container.querySelector("header")?.textContent).not.toContain("unsaved");
    expect(text()).toContain("unsaved mapping");

    // Saved, the engine stores the policy with every option spelt out.
    await click(button("Save mapping"));
    expect(
      JSON.parse(
        (
          database.prepare("SELECT policy FROM imports WHERE id = ?").get(importId) as {
            policy: string;
          }
        ).policy,
      ),
    ).toEqual({ duplicates: "update", matchField: "email", create: true, emptyCells: "keep" });

    // Back to leaving them alone for the run below.
    await click(radio("Leave them as they are"));
    expect(text()).not.toContain("Empty cells");
    await click(button("Save mapping"));
    expect(
      JSON.parse(
        (
          database.prepare("SELECT policy FROM imports WHERE id = ?").get(importId) as {
            policy: string;
          }
        ).policy,
      ),
    ).toEqual({ duplicates: "skip" });
  });

  test("run queues the batch; the screen polls, and the result shows the counts, the rows with reasons, the imported records and the report", async () => {
    // The mapping, saved through the API the Select would call.
    await fetch(`/api/heyo-crm/imports/${importId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-heyo-crm-client": "admin" },
      body: JSON.stringify({
        mapping: { Nazwa: "name", "E-mail": "email", Firma: "company", Status: "status" },
      }),
    });
    await mount(`/clients/import/${importId}`);
    expect(container.textContent).toContain("4 of 4 mapped");
    expect(container.textContent).not.toContain("would be invalid");
    expect((button("Run import") as unknown as HTMLButtonElement).disabled).toBe(false);
    await click(button("Run import"));
    expect(container.textContent).toContain("Waiting for the queue");
    expect(queue.messages).toHaveLength(1);
    expect(database.prepare("SELECT status FROM imports WHERE id = ?").get(importId)).toEqual({
      status: "queued",
    });

    // The Worker's consumer, then the screen again.
    await queue.drain(crm);
    await mount(`/clients/import/${importId}`);
    const text = container.textContent ?? "";
    expect(text).toContain("completed with errors");
    // Anna and Piotr created; the repeat skipped; the bad email invalid; "Bez maila" created without one.
    expect(
      database
        .prepare("SELECT created, updated, skipped, invalid FROM imports WHERE id = ?")
        .get(importId),
    ).toEqual({ created: 3, updated: 0, skipped: 1, invalid: 1 });
    expect(text).toContain("Created");
    expect(text).toContain("Invalid");
    expect(text).toContain("Existing clients left as they were.");
    expect(container.querySelector("tbody")?.textContent).toContain(
      "email: has to be an email address",
    );
    expect(container.textContent).not.toContain("not-an-email");
    const anchors = [...container.querySelectorAll("a")];
    expect(
      anchors
        .find((element) => element.textContent?.includes("Show the 3 imported"))
        ?.getAttribute("href"),
    ).toBe(`/api/heyo-crm/admin/clients?import=${importId}`);
    const report = anchors.find((element) => element.textContent?.includes("Download the report"));
    expect(report?.getAttribute("href")).toBe(`/api/heyo-crm/imports/${importId}/report`);
    expect(bucket.objects.has(`imports/${importId}/report.csv`)).toBe(true);

    // The imported records are the clients table narrowed by the import, under a trail that names the file.
    await mount(`/clients?import=${importId}`);
    expect(container.textContent).toContain("1–3 of 3");
    const trail = container.querySelector("header")?.textContent ?? "";
    expect(trail).toContain("Clients");
    expect(trail).toContain("targi.csv");
    expect(trail).toContain("Imported");
    expect(container.querySelector("tbody")?.textContent).not.toContain("Jan Kowalski");
  });

  test("cancelling a draft discards it and goes back to the table, so nothing is left to find later", async () => {
    const form = new FormData();
    form.set("file", new File(["name,email\nLater,later@example.test\n"], "later.csv"));
    form.set("model", "clients");
    const response = await fetch("/api/heyo-crm/imports", {
      method: "POST",
      body: form,
      headers: { "x-heyo-crm-client": "admin" },
    });
    const { import: draft } = (await response.json()) as { import: { id: string } };
    await mount(`/clients/import/${draft.id}`);
    await click(button("Cancel import"));
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM imports WHERE id = ?").get(draft.id),
    ).toEqual({ n: 0 });
  });
});

describe("the timeline", () => {
  test("the card tells the story: imported, then a status change with before and after, then archived", async () => {
    const anna = database
      .prepare("SELECT id FROM records WHERE model_id = 'mdl_clients' AND data LIKE '%anna.nowak%'")
      .get() as { id: string };
    await mount(`/clients/${anna.id}`);
    expect(container.textContent).toContain("History");
    expect(container.textContent).toContain("Imported");

    // A note and a status, saved: the line names the status move and only the note's name.
    await typeInto(input("Notes"), "Called; wants a demo on Monday");
    await click(button("Save"));
    await act(async () => {
      database.run(
        "UPDATE records SET data = json_set(data, '$.status', 'in-contact'), version = version + 1 WHERE id = ?",
        [anna.id],
      );
    });
    await mount(`/clients/${anna.id}`);
    const history = container.textContent ?? "";
    expect(history).toContain("Updated");
    expect(history).toContain("Notes");
    const timeline = database
      .prepare("SELECT type, data FROM timeline WHERE record_id = ? ORDER BY id")
      .all(anna.id) as { type: string; data: string }[];
    expect(timeline.map((entry) => entry.type)).toEqual(["imported", "updated"]);
    expect(JSON.parse(timeline[1]?.data ?? "{}")).toEqual({ changed: ["notes"] });
    expect(JSON.stringify(timeline)).not.toContain("demo on Monday");
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

describe("settings", () => {
  test("/settings opens on Team, which lists the accounts with their role and a way to invite", async () => {
    await mount("/settings");
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/settings/team");

    // One row in the sidebar; the strip under the bar carries the tabs.
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((element) =>
      element.textContent?.trim(),
    );
    expect(tabs).toEqual(["Team", "Models", "API keys", "Events", "Webhooks", "Activity"]);
    const sidebar = container.querySelector('[data-slot="sidebar-content"]')?.textContent ?? "";
    expect(sidebar).toContain("Settings");
    expect(sidebar).not.toContain("Webhooks");

    const text = container.textContent ?? "";
    expect(text).toContain("owner@acme.test");
    expect(text).toContain("anna@acme.test");
    // The name and the address are columns of their own.
    const headers = [...container.querySelectorAll("thead th")].map((element) =>
      element.textContent?.trim(),
    );
    expect(headers.slice(0, 2)).toEqual(["Name", "Email"]);
    expect(
      container.querySelector('[aria-label="Role for anna@acme.test"]')?.textContent,
    ).toContain("sales");
    // You cannot deactivate yourself from this screen.
    expect(
      container
        .querySelector('[aria-label="Role for owner@acme.test"]')
        ?.getAttribute("disabled") ??
        container
          .querySelector('[aria-label="Role for owner@acme.test"]')
          ?.getAttribute("aria-disabled"),
    ).not.toBeNull();

    await click(button("Invite"));
    expect(dialog()?.textContent).toContain("Invite to the team");
    expect(findControl(document, "Email")).not.toBeNull();
    expect(findControl(document, "Role")).not.toBeNull();
    await pressEscape();
  });

  test("inviting shows the single-use link once; the invited row offers a new link and withdrawal", async () => {
    await mount("/settings/team");
    await click(button("Invite"));
    await typeInto(findControl(dialog() as ParentNode, "Email") as HTMLElement, "Bartek@Acme.test");
    await typeInto(findControl(dialog() as ParentNode, "Name") as HTMLElement, "Bartek");
    await click(dialogButton("Create invitation"));

    // The link dialog replaced the form: one dialog at a time, the link in
    // a read-only field with a copy button, the address and role in words.
    const shown = dialog();
    expect(shown?.textContent).toContain("Send this link");
    expect(shown?.textContent).toContain("bartek@acme.test joins as sales");
    const field = shown?.querySelector("input") as HTMLInputElement | null;
    expect(field?.value).toContain("/api/heyo-crm/admin/invite?token=");
    expect(field?.readOnly).toBe(true);
    const token = decodeURIComponent(String(field?.value.split("token=")[1]));
    expect(
      database
        .prepare("SELECT COUNT(*) AS n FROM invitations WHERE token_hash = ?")
        .get(await hashToken(token)),
    ).toEqual({ n: 1 });
    await pressEscape();

    const row = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("bartek@acme.test"),
    );
    expect(row?.textContent).toContain("invited");
    expect(row?.textContent).toContain("New link");
    expect(
      row?.querySelector('button[aria-label="Withdraw invitation for bartek@acme.test"]'),
    ).not.toBeNull();

    // A new link voids the one above.
    await click(
      [...(row?.querySelectorAll("button") ?? [])].find((element) =>
        element.textContent?.includes("New link"),
      ) as HTMLElement,
    );
    expect(dialog()?.textContent).toContain("the earlier link no longer works");
    await pressEscape();
    expect(
      database
        .prepare("SELECT used_at FROM invitations WHERE token_hash = ?")
        .get(await hashToken(token)),
    ).not.toEqual({ used_at: null });

    // Withdrawing asks, then removes the account.
    await click(
      container.querySelector(
        'button[aria-label="Withdraw invitation for bartek@acme.test"]',
      ) as HTMLElement,
    );
    expect(dialog()?.textContent).toContain("Withdraw the invitation for bartek@acme.test?");
    await click(dialogButton("Withdraw"));
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain("bartek@acme.test");
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'bartek@acme.test'").get(),
    ).toEqual({ n: 0 });
  });

  test("access is one select: read-only and all records for a salesperson, and No access deactivates; choosing again reactivates", async () => {
    await mount("/settings/team");
    const annaRow = () =>
      [...container.querySelectorAll("tbody tr")].find((element) =>
        element.textContent?.includes("anna@acme.test"),
      );
    const rowButton = (label: string) =>
      [...(annaRow()?.querySelectorAll("button") ?? [])].find((element) =>
        element.textContent?.includes(label),
      ) as HTMLElement;
    const choose = async (label: string) => {
      await click(control("Access for anna@acme.test"));
      await click(
        [...document.querySelectorAll('[role="option"]')].find(
          (element) => element.textContent?.trim() === label,
        ) as HTMLElement,
      );
    };

    expect(control("Access for anna@acme.test").textContent).toContain("Edit own records");
    await choose("Read-only, all records");
    expect(
      database.prepare("SELECT access, scope, status FROM users WHERE id = 'usr_anna'").get(),
    ).toEqual({ access: "read", scope: "all", status: "active" });
    expect(control("Access for anna@acme.test").textContent).toContain("Read-only, all records");
    await choose("Edit own records");
    expect(database.prepare("SELECT access, scope FROM users WHERE id = 'usr_anna'").get()).toEqual(
      { access: "edit", scope: "own" },
    );

    await click(rowButton("Reset password"));
    expect(dialog()?.textContent).toContain("Send this reset link");
    expect((dialog()?.querySelector("input") as HTMLInputElement | null)?.value).toContain(
      "/api/heyo-crm/admin/reset-password?token=",
    );
    await pressEscape();

    // Anna has a session; deactivating ends it.
    const annaToken = randomToken();
    database.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('ses_anna_live', 'usr_anna', ?, ?, ?)`,
      [await hashToken(annaToken), Date.now() + 60_000, Date.now()],
    );
    await choose("No access");
    expect(dialog()?.textContent).toContain("Deactivate Anna?");
    expect(dialog()?.textContent).toContain("nothing disappears");
    await click(dialogButton("Deactivate"));
    expect(dialog()).toBeNull();
    expect(annaRow()?.textContent).toContain("disabled");
    expect(control("Access for anna@acme.test").textContent).toContain("No access");
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'usr_anna'").get(),
    ).toEqual({ n: 0 });
    expect(annaRow()?.querySelector('button[aria-label="Remove anna@acme.test"]')).not.toBeNull();

    await choose("Edit own records");
    expect(annaRow()?.textContent).toContain("active");
    expect(rowButton("Reset password")).toBeTruthy();

    // Your own row has no actions, and a locked role and access.
    const ownerRow = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("owner@acme.test"),
    );
    expect(
      [...(ownerRow?.querySelectorAll("button") ?? [])]
        .map((element) => element.textContent?.trim())
        .filter((text) => text && text !== "admin" && text !== "Full access"),
    ).toEqual([]);
    const own = control("Access for owner@acme.test");
    expect(own.textContent).toContain("Full access");
    expect(
      own.getAttribute("disabled") ??
        own.getAttribute("aria-disabled") ??
        own.getAttribute("data-disabled"),
    ).not.toBeNull();
  });

  test("Models lists the built-in Clients model and its fields", async () => {
    await mount("/settings/models");
    const text = container.textContent ?? "";
    expect(text).toContain("Clients");
    expect(text).toContain("built-in");
    // The editor's list: the fields that are rows. The two system columns
    // (`lifecycle`, `external_id`) are shown in the model's own editor.
    expect(text).toContain("Name, Email, Phone, Company, Status, Next contact, Notes");
    expect(text).toContain("Umowy");
  });

  test("API lists keys by prefix and last four with their scopes, and the dialog offers exactly the configured scopes", async () => {
    await mount("/settings/api");
    const text = container.textContent ?? "";
    expect(text).toContain("production SaaS");
    expect(text).toContain("crm_ab…z9q4");
    expect(text).toContain("events:write");
    const row = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("production SaaS"),
    );
    expect(row?.textContent).not.toContain("key_hash");

    await click(button("New API key"));
    const body = dialog()?.textContent ?? "";
    expect(body).toContain("New API key");
    for (const scope of ["clients:read", "clients:write", "events:write"]) {
      expect(body).toContain(scope);
    }
    await pressEscape();
  });

  test("revoking asks first and names the key; confirmed, the row is gone and the key stops working", async () => {
    const issued = await crm.auth.apiKeys.issue(
      { name: "staging SaaS", scopes: ["clients:read"] },
      { id: "usr_owner", source: "session", role: "admin", permissions: ["*"] },
    );
    await mount("/settings/api");
    const row = () =>
      [...container.querySelectorAll("tbody tr")].find((element) =>
        element.textContent?.includes("staging SaaS"),
      );
    expect(row()).not.toBeUndefined();
    await click(
      [...(row()?.querySelectorAll("button") ?? [])].find((element) =>
        element.textContent?.includes("Revoke"),
      ) as HTMLElement,
    );
    const open = dialog();
    expect(open?.textContent).toContain("Revoke staging SaaS?");
    expect(open?.textContent).toContain(`${issued.prefix}…${issued.last4}`);

    // Cancel: nothing happened.
    await click(dialogButton("Cancel"));
    expect(dialog()).toBeNull();
    expect(row()).not.toBeUndefined();

    // Confirm: the row leaves the list, and the key answers 401 from now on.
    await click(
      [...(row()?.querySelectorAll("button") ?? [])].find((element) =>
        element.textContent?.includes("Revoke"),
      ) as HTMLElement,
    );
    await click(dialogButton("Revoke"));
    expect(dialog()).toBeNull();
    expect(row()).toBeUndefined();
    expect(container.textContent).toContain("production SaaS");
    const refused = await crm.handler(
      new Request("http://crm.test/api/heyo-crm/v1/clients/x", {
        headers: { authorization: `Bearer ${issued.key}` },
      }),
    );
    expect(refused.status).toBe(401);
  });

  test("rotating shows the new key once; the old one is revoked in the same breath", async () => {
    const issued = await crm.auth.apiKeys.issue(
      { name: "rotating SaaS", scopes: ["events:write"] },
      { id: "usr_owner", source: "session", role: "admin", permissions: ["*"] },
    );
    await mount("/settings/api");
    const row = () =>
      [...container.querySelectorAll("tbody tr")].find((element) =>
        element.textContent?.includes("rotating SaaS"),
      );
    await click(
      [...(row()?.querySelectorAll("button") ?? [])].find((element) =>
        element.textContent?.includes("Rotate"),
      ) as HTMLElement,
    );
    expect(dialog()?.textContent).toContain("Rotate rotating SaaS?");
    expect(dialog()?.textContent).toContain("events:write");
    await click(dialogButton("Rotate"));

    // The once-only dialog, with a value that is a key.
    const shown = dialog();
    expect(shown?.textContent).toContain("Copy this key");
    const value = (shown?.querySelector("input") as HTMLInputElement | null)?.value ?? "";
    expect(value).toMatch(/^crm_/);
    expect(value).not.toBe(issued.key);
    await pressEscape();

    // One row by that name, with the new prefix; the old value is dead.
    const rows = [...container.querySelectorAll("tbody tr")].filter((element) =>
      element.textContent?.includes("rotating SaaS"),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain(value.slice(0, 10));
    expect(rows[0]?.textContent).not.toContain(issued.prefix);
    expect(
      (
        await crm.handler(
          new Request("http://crm.test/api/heyo-crm/v1/events", {
            method: "POST",
            headers: { authorization: `Bearer ${issued.key}`, "content-type": "application/json" },
            body: "{}",
          }),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await crm.handler(
          new Request("http://crm.test/api/heyo-crm/v1/events", {
            method: "POST",
            headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
            body: "{}",
          }),
        )
      ).status,
    ).toBe(422);
  });

  test("Activity reads the audit trail in words, with the person named; sign-ins are their own filter", async () => {
    await mount("/settings/activity");
    const text = container.textContent ?? "";
    expect(text).toContain("Made a reset link for Anna");
    expect(text).toContain("Changed Anna");
    expect(text).toContain("status active → disabled");
    expect(text).toContain("Revoked an API key");
    expect(text).toContain("Added a field");
    expect(text).toContain("Umowy · Tytuł");
    expect(text).toContain("Owner");
    expect(text).not.toContain("Signed in");
    expect(text).not.toContain("user.invited");
  });

  test("Activity is searched by what the lines say and filtered by type on the server", async () => {
    await mount("/settings/activity");
    const rows = () =>
      [...container.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "");

    // The search matches the sentence on screen, not the stored action.
    await typeInto(control("Search activity…"), "reset link");
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().every((row) => row.includes("reset link"))).toBe(true);
    await typeInto(control("Search activity…"), "");

    // Type → Sign-ins asks the engine for the `auth.` lines only.
    await click(button("Filter"));
    await click(document.querySelector('[aria-label="Type"]') as HTMLElement);
    await click(
      [...document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent?.trim() === "Sign-ins",
      ) as HTMLElement,
    );
    await pressEscape();
    expect(button("Filter").textContent).toContain("1");
    expect(container.textContent).not.toContain("Added a field");

    // Cleared, the trail opens on the changes again.
    await click(button("Filter"));
    await click(
      [...document.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === "Clear filters",
      ) as HTMLElement,
    );
    await pressEscape();
    expect(container.textContent).toContain("Added a field");
  });

  test("Webhooks lists the receiver and the delivery log with status, the receiver's response and Replay", async () => {
    await mount("/settings/webhooks");
    const text = container.textContent ?? "";
    expect(text).toContain("https://app.acme.test/hooks/crm");
    expect(text).toContain("client.assigned, client.reassigned");
    expect(text).not.toContain("enc");

    // The log, newest first, with what the receiver answered.
    const rows = [...container.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "");
    const dead = rows.find((row) => row.includes("failed"));
    const ok = rows.find((row) => row.includes("delivered"));
    expect(dead).toContain("client.reassigned");
    expect(dead).toContain("connection refused");
    expect(ok).toContain("client.assigned");
    expect(ok).toContain('200 · {"received":true}');
    // Newest first.
    expect(rows.indexOf(dead as string)).toBeLessThan(rows.indexOf(ok as string));
    expect(text).toContain("Replay");
    expect(text).toContain("Send test");

    // Clicking the receiver filters the log to it.
    const receiver = [...container.querySelectorAll("tbody tr")].find((row) =>
      row.textContent?.includes("app.acme.test"),
    );
    await click(receiver as HTMLElement);
    expect(container.textContent).toContain("Deliveries for this subscription");

    // The subscription dialog lists the five client events.
    await click(button("Subscribe receiver"));
    const body = dialog()?.textContent ?? "";
    for (const event of [
      "client.assigned",
      "client.unassigned",
      "client.reassigned",
      "client.updated",
      "client.archived",
    ]) {
      expect(body).toContain(event);
    }
    expect(findControl(document, "Secret")).not.toBeNull();
    await pressEscape();
  });

  test("deleting a subscription names what is lost", async () => {
    await mount("/settings/webhooks");
    await click(container.querySelector('button[aria-label="Delete subscription"]') as HTMLElement);
    const open = dialog();
    expect(open?.textContent).toContain("Delete this subscription?");
    expect(open?.textContent).toContain("https://app.acme.test/hooks/crm");
    expect(open?.textContent).toContain("client.assigned, client.reassigned");
    await click(dialogButton("Cancel"));
    expect(dialog()).toBeNull();
  });

  test("Send test delivers a signed event now and the log shows the receiver's own answer", async () => {
    await mount("/settings/webhooks");
    await click(button("Send test"));
    // The receiver here is this very handler, which answers a 404 for a URL
    // outside its mount: the honest answer, in the log, with the body.
    const rows = [...container.querySelectorAll("tbody tr")].map((row) => row.textContent ?? "");
    const test = rows.find((row) => row.includes("webhook.test"));
    expect(test).toContain("404");
    expect(test).toContain("This handler serves /api/heyo-crm");
    expect(test).toContain("pending");
    const delivery = database
      .prepare(
        "SELECT request_body, response_status FROM webhook_deliveries WHERE event_type = 'webhook.test'",
      )
      .get() as { request_body: string; response_status: number };
    expect(delivery.response_status).toBe(404);
    expect(JSON.parse(delivery.request_body)).toMatchObject({ type: "webhook.test", client: null });
  });

  test("a new subscription is made from the dialog; the secret never comes back", async () => {
    await mount("/settings/webhooks");
    await click(button("Subscribe receiver"));
    await typeInto(findControl(document, "URL") as HTMLElement, "https://other.acme.test/hooks");
    await typeInto(findControl(document, "Secret") as HTMLElement, "another-secret-of-sixteen");
    await click(dialogButton("Subscribe"));
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain("https://other.acme.test/hooks");
    expect(container.textContent).not.toContain("another-secret-of-sixteen");
    const row = database
      .prepare("SELECT secret_encrypted FROM webhooks WHERE url = 'https://other.acme.test/hooks'")
      .get() as { secret_encrypted: string };
    expect(row.secret_encrypted).toMatch(/^v1\./);
    expect(row.secret_encrypted).not.toContain("another-secret-of-sixteen");
  });

  test("without ENCRYPTION_KEY the tab says what to set and offers no dialog", async () => {
    // A second instance over the same adapter, never closed: closing it
    // would close the suite's database.
    const bare = heyoCrm({ database: () => adapter, admin: { path: "/admin", title: "Acme CRM" } });
    const handler = crm;
    crm = bare;
    try {
      await mount("/settings/webhooks");
      expect(container.textContent).toContain("ENCRYPTION_KEY is not set");
      expect(
        [...container.querySelectorAll("button")].some((element) =>
          element.textContent?.includes("Subscribe receiver"),
        ),
      ).toBe(false);
    } finally {
      crm = handler;
    }
  });
});

// ---------------------------------------------------------------------------
// Unmatched events
// ---------------------------------------------------------------------------

describe("unmatched events", () => {
  const owner = {
    id: "usr_owner",
    source: "session" as const,
    role: "admin" as const,
    permissions: ["*"],
  };
  const saas = {
    id: "key_saas",
    source: "api-key" as const,
    role: null,
    permissions: ["events:write", "clients:read"],
  };

  test("a conflicting event waits with its reason; Attach searches the book and applies it to the chosen client", async () => {
    const clients = (await crm.models.get("clients"))!;
    const alicja = await crm.records.create(
      owner,
      clients,
      { data: { name: "Alicja Konflikt", email: "alicja@acme.test" }, externalId: "saas-alicja" },
      { source: "panel", trusted: true },
    );
    await crm.records.create(
      owner,
      clients,
      { data: { name: "Beata Konflikt", email: "beata@acme.test" } },
      { source: "panel" },
    );
    const result = await crm.events.ingest(saas, {
      id: "signup:conflict",
      type: "registered",
      occurred_at: "2026-03-01T10:00:00Z",
      client: { external_id: "saas-alicja", email: "beata@acme.test" },
    });
    expect(result.event.status).toBe("unmatched");

    await mount("/settings/events?status=unmatched");
    const text = container.textContent ?? "";
    expect(text).toContain("registered");
    expect(text).toContain("beata@acme.test");
    expect(text).toContain("saas-alicja");
    expect(text).toContain("id and email disagree");

    await click(button("Attach"));
    const open = dialog();
    expect(open?.textContent).toContain("Attach to a client");
    // Prefilled with the address; the administrator looks for Alicja instead.
    expect((findControl(document, "Find the client") as HTMLInputElement | null)?.value).toBe(
      "beata@acme.test",
    );
    await typeInto(findControl(document, "Find the client") as HTMLElement, "Alicja");
    const candidate = [...(dialog()?.querySelectorAll("button[aria-pressed]") ?? [])].find(
      (element) => element.textContent?.includes("Alicja Konflikt"),
    );
    expect(candidate).not.toBeUndefined();
    await click(candidate as HTMLElement);
    await click(dialogButton("Attach"));
    expect(dialog()).toBeNull();
    // Opens the client it was attached to; the lifecycle moved.
    expect(window.location.pathname).toBe(`/api/heyo-crm/admin/clients/${alicja.id}`);
    expect(
      (
        database.prepare("SELECT lifecycle FROM records WHERE id = ?").get(String(alicja.id)) as {
          lifecycle: string;
        }
      ).lifecycle,
    ).toBe("registered");
    await mount("/settings/events?status=unmatched");
    expect(container.textContent).toContain("Nothing waits for a decision");
    // The whole log still has it, applied.
    await mount("/settings/events");
    const applied = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("saas-alicja"),
    );
    expect(applied?.textContent).toContain("applied");
  });

  test("Dismiss asks first and keeps the row marked; the screen is empty again", async () => {
    const clients = (await crm.models.get("clients"))!;
    const old = await crm.records.create(
      owner,
      clients,
      { data: { name: "Stary Klient", email: "stary@acme.test" }, externalId: "saas-stary" },
      { source: "panel", trusted: true },
    );
    await crm.records.archive(owner, clients, String(old.id), { source: "panel" });
    const result = await crm.events.ingest(saas, {
      id: "signup:stary",
      type: "activated",
      occurred_at: "2026-03-01T10:00:00Z",
      client: { external_id: "saas-stary" },
    });
    expect(result.event.reason).toBe("archived");

    // Home says something waits, and links to it.
    await mount("/");
    expect(container.textContent).toContain("1 event from your SaaS waits for a decision");
    await click(link("/api/heyo-crm/admin/settings/events?status=unmatched"));
    expect(window.location.search).toBe("?status=unmatched");
    expect(container.textContent).toContain("the match is archived");
    await click(container.querySelector('button[aria-label="Dismiss event"]') as HTMLElement);
    expect(dialog()?.textContent).toContain("Dismiss this event?");
    await click(dialogButton("Dismiss"));
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain("Nothing waits for a decision");
    expect(
      (
        database.prepare("SELECT status FROM events WHERE id = ?").get(result.event.id) as {
          status: string;
        }
      ).status,
    ).toBe("dismissed");
  });
});

// ---------------------------------------------------------------------------
// Allocation and the sales team
// ---------------------------------------------------------------------------

describe("allocation", () => {
  test("the clients table offers Allocate; the dialog counts the pool once a recipient is chosen, and the commit is one batch", async () => {
    await mount("/clients");
    const inPool = (
      database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL",
        )
        .get() as { n: number }
    ).n;
    expect(inPool).toBeGreaterThanOrEqual(3);

    await click(button("Allocate"));
    const open = dialog();
    expect(open?.textContent).toContain("Allocate clients");
    expect(open?.textContent).toContain("the whole table");
    expect(open?.textContent).toContain("Choose the recipient");
    expect(findControl(open as ParentNode, "How many")).not.toBeNull();
    // Nothing to press yet: no recipient, no number. The kind reads in
    // words, not as its value.
    expect(open?.querySelector('[aria-label="Action"]')?.textContent).toContain(
      "Allocate from the pool",
    );
    expect(
      [...(open?.querySelectorAll("button") ?? [])]
        .find((element) => element.textContent?.trim() === "Allocate")
        ?.hasAttribute("disabled"),
    ).toBe(true);

    // The recipient, from the team the dialog loaded.
    await click(open?.querySelector('[aria-label="To"]') as HTMLElement);
    const anna = [...document.querySelectorAll('[role="option"]')].find((element) =>
      element.textContent?.includes("Anna"),
    );
    expect(anna).toBeDefined();
    await click(anna as HTMLElement);
    expect(dialog()?.textContent).toContain(`${inPool}`);
    expect(dialog()?.textContent).toContain("eligible right now in the pool");
    expect(dialog()?.textContent).toContain("Nothing is reserved");

    await typeInto(findControl(dialog() as ParentNode, "How many") as HTMLElement, "2");
    await click(dialogButton("Allocate 2 clients to Anna"));
    expect(dialog()).toBeNull();

    // One batch: two owners, two items, two lines, two events, one audit line.
    const batch = database
      .prepare(
        "SELECT id, kind, to_user_id, from_user_id, requested, assigned FROM allocation_batches",
      )
      .get() as Record<string, unknown>;
    expect(batch).toMatchObject({
      kind: "assign",
      to_user_id: "usr_anna",
      from_user_id: null,
      requested: 2,
      assigned: 2,
    });
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM records WHERE owner_id = 'usr_anna'").get(),
    ).toEqual({ n: 2 });
    expect(
      database
        .prepare("SELECT COUNT(*) AS n FROM allocation_items WHERE batch_id = ?")
        .get(batch.id as string),
    ).toEqual({ n: 2 });
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM timeline WHERE type = 'assigned'").get(),
    ).toEqual({ n: 2 });
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM outbox WHERE type = 'client.assigned'").get(),
    ).toEqual({ n: 2 });
    expect(
      database
        .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'allocation.assign'")
        .get(),
    ).toEqual({ n: 1 });
    // The oldest two: the table is reloaded and the pool is smaller.
    expect(
      database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL",
        )
        .get(),
    ).toEqual({ n: inPool - 2 });
  });

  test("a short pool is refused inside the dialog with the true number, and nothing changes", async () => {
    await mount("/clients");
    const before = database.prepare("SELECT COUNT(*) AS n FROM allocation_batches").get();
    const inPool = (
      database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL",
        )
        .get() as { n: number }
    ).n;
    await click(button("Allocate"));
    await click(dialog()?.querySelector('[aria-label="To"]') as HTMLElement);
    await click(
      [...document.querySelectorAll('[role="option"]')].find((element) =>
        element.textContent?.includes("Anna"),
      ) as HTMLElement,
    );
    await typeInto(findControl(dialog() as ParentNode, "How many") as HTMLElement, String(inPool));
    // The pool moves under the dialog: somebody else took one.
    const taken = database
      .prepare(
        "SELECT id FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL ORDER BY created_at, id LIMIT 1",
      )
      .get() as { id: string };
    database.run("UPDATE records SET owner_id = 'usr_owner' WHERE id = ?", [taken.id]);
    await click(dialogButton(`Allocate ${inPool}`));
    // Still open, with the engine's sentence and the fresh count.
    expect(dialog()).not.toBeNull();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
      `Only ${inPool - 1} of the ${inPool}`,
    );
    expect(database.prepare("SELECT COUNT(*) AS n FROM allocation_batches").get()).toEqual(before);
    expect(
      database.prepare("SELECT COUNT(*) AS n FROM records WHERE owner_id = 'usr_anna'").get(),
    ).toEqual({ n: 2 });
    await pressEscape();
    database.run("UPDATE records SET owner_id = NULL WHERE id = ?", [taken.id]);
  });

  test("Home counts the team from the database, opens a person's book, and lists the allocation; the line opens the records it moved", async () => {
    await mount("/");
    const text = container.textContent ?? "";
    expect(text).toContain("In the pool");
    expect(text).toContain("Sales team");
    const annaRow = [...container.querySelectorAll("tbody tr")].find((element) =>
      element.textContent?.includes("Anna"),
    );
    expect(annaRow?.textContent).toContain("2");
    expect(text).toContain("Recent activity");
    expect(text).toContain("Allocated 2 clients to Anna");

    // The row opens Anna's clients: the table with the owner filter set.
    await click(annaRow as HTMLElement);
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");
    expect(window.location.search).toBe("?owner=usr_anna");
    expect(container.textContent).toContain("1–2 of 2");
    expect(control("Owner").textContent).toContain("Anna");

    // The activity line opens the batch: exactly what it moved.
    const batch = database.prepare("SELECT id FROM allocation_batches").get() as { id: string };
    await mount("/");
    await click(link(`/api/heyo-crm/admin/allocations/${batch.id}`));
    expect(container.querySelector("header")?.textContent).toContain("Home");
    expect(container.querySelector("header")?.textContent).toContain("Allocation: 2 to Anna");
    expect(container.textContent).toContain("1–2 of 2");
    // History, not a place to allocate from.
    expect(
      [...container.querySelectorAll("button")].some(
        (element) => element.textContent?.trim() === "Allocate",
      ),
    ).toBe(false);
  });

  test("the owner is a field of the card: changed and saved, it moves the client as an allocation of one", async () => {
    const mine = database
      .prepare("SELECT id FROM records WHERE owner_id = 'usr_anna' ORDER BY created_at LIMIT 1")
      .get() as { id: string };
    await mount(`/clients/${mine.id}`);
    expect(container.textContent).toContain("Allocated to Anna");
    expect(control("Owner").textContent).toContain("Anna");
    // No built-in allocation on the card: its menu is the record's own.
    await click(container.querySelector('button[aria-label="Record actions"]') as HTMLElement);
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((element) =>
      element.textContent?.trim(),
    );
    expect(items).toEqual(["Archive…"]);
    await pressEscape();

    await click(control("Owner"));
    await click(
      [...document.querySelectorAll('[role="option"]')].find((element) =>
        element.textContent?.includes("Nobody"),
      ) as HTMLElement,
    );
    expect(container.querySelector("header")?.textContent).toContain("unsaved");
    await click(button("Save"));
    expect(database.prepare("SELECT owner_id FROM records WHERE id = ?").get(mine.id)).toEqual({
      owner_id: null,
    });
    expect(
      database
        .prepare(
          "SELECT kind, from_user_id, assigned FROM allocation_batches ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ kind: "release", from_user_id: "usr_anna", assigned: 1 });
    expect(container.textContent).toContain("Released to the pool");
    expect(control("Owner").textContent).toContain("Nobody — in the pool");

    // And back to Anna the same way.
    await click(control("Owner"));
    await click(
      [...document.querySelectorAll('[role="option"]')].find((element) =>
        element.textContent?.includes("Anna"),
      ) as HTMLElement,
    );
    await click(button("Save"));
    expect(database.prepare("SELECT owner_id FROM records WHERE id = ?").get(mine.id)).toEqual({
      owner_id: "usr_anna",
    });
  });

  test("a new client with an owner chosen in the form is allocated on creation, history and all", async () => {
    await mount("/clients/new");
    await typeInto(input("Name"), "Owned From The Start");
    await click(control("Owner"));
    await click(
      [...document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent?.trim() === "Owner",
      ) as HTMLElement,
    );
    await click(button("Save"));
    expect(window.location.pathname).toMatch(/\/api\/heyo-crm\/admin\/clients\/rec_/);
    const row = database
      .prepare(
        "SELECT id, owner_id FROM records WHERE json_extract(data, '$.name') = 'Owned From The Start'",
      )
      .get() as { id: string; owner_id: string };
    expect(row.owner_id).toBe("usr_owner");
    expect(
      database
        .prepare(
          "SELECT kind, to_user_id, assigned FROM allocation_batches WHERE id = (SELECT batch_id FROM allocation_items WHERE record_id = ?)",
        )
        .get(row.id),
    ).toEqual({ kind: "assign", to_user_id: "usr_owner", assigned: 1 });
    expect(container.textContent).toContain("Allocated to you");
    expect(control("Owner").textContent).toContain("Owner");
    // Out of the way, so the books the next tests count are as they were.
    database.run("UPDATE records SET archived_at = ? WHERE id = ?", [Date.now(), row.id]);
  });

  test("a card opened from a filtered table steps through that table, and the trail goes back to it", async () => {
    const filter = JSON.stringify([{ field: "owner_id", op: "eq", value: "usr_anna" }]);
    await mount(`/clients?filter=${encodeURIComponent(filter)}&sort=name`);
    const rows = [...container.querySelectorAll("tbody tr")];
    const names = rows.map((row) => row.querySelector("td:nth-child(2)")?.textContent?.trim());
    expect(rows.length).toBe(2);
    await click(rows[0] as HTMLElement);
    expect(container.textContent).toContain("1 of 2");
    const previous = container.querySelector('button[aria-label="Previous record"]');
    expect(
      previous?.hasAttribute("disabled") || previous?.getAttribute("aria-disabled") === "true",
    ).toBe(true);
    await click(container.querySelector('button[aria-label="Next record"]') as HTMLElement);
    expect(container.textContent).toContain("2 of 2");
    expect(container.querySelector("h1")?.textContent).toBe(names[1]);
    // The trail is the table as it was: the filter and the sort kept.
    const back = [...container.querySelectorAll("header a")].find(
      (element) => element.textContent?.trim() === "Clients",
    );
    await click(back as HTMLElement);
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/clients");
    expect(new URLSearchParams(window.location.search).get("filter")).toBe(filter);
    expect(new URLSearchParams(window.location.search).get("sort")).toBe("name");
    expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(container.querySelector('[aria-label="Filters"]')?.textContent).toContain("1");
  });
});

// ---------------------------------------------------------------------------
// A salesperson
// ---------------------------------------------------------------------------

describe("changing the ticked rows", () => {
  const inPool = () =>
    (
      database
        .prepare(
          "SELECT id, json_extract(data, '$.name') AS name FROM records WHERE model_id = 'mdl_clients' AND owner_id IS NULL AND archived_at IS NULL ORDER BY created_at LIMIT 2",
        )
        .all() as { id: string; name: string }[]
    ).filter((entry) => entry.name);
  const option = (label: string) =>
    [...document.querySelectorAll('[role="option"]')].find(
      (element) => element.textContent?.trim() === label,
    ) as HTMLElement;
  const tick = async (name: string) =>
    click(container.querySelector(`[role="checkbox"][aria-label="Select ${name}"]`) as HTMLElement);

  test("Change sets one field on every ticked record: the status, as each record's own save would", async () => {
    const picked = inPool();
    expect(picked).toHaveLength(2);
    await mount("/clients?owner=none");
    for (const entry of picked) await tick(entry.name);
    await click(button("Change 2"));

    const open = dialog() as HTMLElement;
    expect(open.textContent).toContain("Change 2 clients");
    expect(open.textContent).toContain("New status");
    // It opens on the field the table already changes in place.
    expect(open.querySelector('[aria-label="Field 1"]')?.textContent).toContain("Status");
    // Nothing chosen yet, and the status cannot be emptied.
    expect(
      [...open.querySelectorAll("button")]
        .find((element) => element.textContent?.trim() === "Apply to 2 clients")
        ?.hasAttribute("disabled"),
    ).toBe(true);
    await click(open.querySelector('[aria-label="Status"]') as HTMLElement);
    await click(option("declined"));
    await click(dialogButton("Apply to 2 clients"));

    expect(dialog()).toBeNull();
    for (const entry of picked) {
      const row = database
        .prepare("SELECT json_extract(data, '$.status') AS status FROM records WHERE id = ?")
        .get(entry.id) as { status: string };
      expect(row.status).toBe("declined");
    }
    // The selection is done with; the table shows what was written.
    expect(container.textContent).not.toContain("selected");
    expect(
      container.querySelector(`[aria-label="Status of ${picked[0]?.name}"]`)?.textContent,
    ).toContain("declined");
  });

  test("the owner is a field like the others: changed on the ticks, it allocates them in one batch", async () => {
    const picked = inPool();
    await mount("/clients?owner=none");
    for (const entry of picked) await tick(entry.name);
    await click(button("Change 2"));
    const open = dialog() as HTMLElement;
    await click(open.querySelector('[aria-label="Field 1"]') as HTMLElement);
    await click(option("Owner"));
    expect(dialog()?.textContent).toContain("Moves them as allocations");
    await click(dialog()?.querySelector('[aria-label="Owner"]') as HTMLElement);
    await click(option("Anna"));
    await click(dialogButton("Apply to 2 clients"));

    expect(dialog()).toBeNull();
    for (const entry of picked) {
      expect(database.prepare("SELECT owner_id FROM records WHERE id = ?").get(entry.id)).toEqual({
        owner_id: "usr_anna",
      });
    }
    expect(
      database
        .prepare(
          "SELECT kind, to_user_id, requested, assigned FROM allocation_batches ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ kind: "assign", to_user_id: "usr_anna", requested: 2, assigned: 2 });
  });
});

describe("a salesperson", () => {
  beforeAll(() => signInAs("usr_anna"));

  test('an administrative address is "nothing here", not a screen of buttons that all fail', async () => {
    // The engine would refuse every request the team screen makes; the
    // panel does not draw it in the first place, so no invite button, no
    // list and no address of a colleague is ever on a salesperson's screen.
    for (const path of ["/settings/team", "/settings/webhooks", "/clients/import", "/imports"]) {
      await mount(path);
      expect(container.textContent).not.toContain("owner@acme.test");
      expect(container.textContent).toContain("Nothing here");
      expect(container.querySelector('[role="alert"]')).toBeNull();
    }
  });

  test("sees their three places, and ticks rows to change them but not to archive them", async () => {
    await mount("/clients");
    const sidebar = container.querySelector('[data-slot="sidebar"]')?.textContent ?? "";
    expect(sidebar).toContain("My clients");
    expect(sidebar).not.toContain("Settings");
    // "My clients" is the Clients table, so the Data tree does not list it again.
    expect(
      container.querySelectorAll('[data-slot="sidebar"] a[href="/api/heyo-crm/admin/clients"]'),
    ).toHaveLength(1);
    expect(button("New client")).toBeTruthy();
    // Their own rows can be ticked and changed together; archiving is not theirs.
    await click(
      container.querySelector(
        '[role="checkbox"][aria-label="Select every row on this page"]',
      ) as HTMLElement,
    );
    expect(button("Change")).toBeTruthy();
    expect(
      [...container.querySelectorAll("button")].some((element) =>
        element.textContent?.trim().startsWith("Archive"),
      ),
    ).toBe(false);
    // Whose clients they are is not theirs to change, so the owner is not offered.
    await click(button("Change"));
    await click(dialog()?.querySelector('[aria-label="Field 1"]') as HTMLElement);
    const offered = [...document.querySelectorAll('[role="option"]')].map((element) =>
      element.textContent?.trim(),
    );
    expect(offered).toContain("Status");
    expect(offered).not.toContain("Owner");
    expect(offered).not.toContain("Email");
    await pressEscape();
    await pressEscape();
    await click(control("Clear selection"));
    // Allocation is not theirs: no button, and the book is their own.
    expect(
      [...container.querySelectorAll("button")].some(
        (element) => element.textContent?.trim() === "Allocate",
      ),
    ).toBe(false);
    const mine = (
      database
        .prepare(
          "SELECT COUNT(*) AS n FROM records WHERE owner_id = 'usr_anna' AND archived_at IS NULL",
        )
        .get() as { n: number }
    ).n;
    expect(container.textContent).toContain(`1–${mine} of ${mine}`);
  });

  test("changes a client's status from the row; whose client it is stays the administrator's", async () => {
    await mount("/clients");
    const trigger = container.querySelector('[aria-label^="Status of "]') as HTMLElement;
    expect(trigger).not.toBeNull();
    expect(container.querySelector('[aria-label^="Owner of "]')).toBeNull();
    const name = (trigger.getAttribute("aria-label") ?? "").replace("Status of ", "");

    await click(trigger);
    await click(
      [...document.querySelectorAll('[role="option"]')].find(
        (element) => element.textContent?.trim() === "in contact",
      ) as HTMLElement,
    );
    const row = database
      .prepare(
        "SELECT json_extract(data, '$.status') AS status FROM records WHERE owner_id = 'usr_anna' AND json_extract(data, '$.name') = ?",
      )
      .get(name) as { status: string };
    expect(row.status).toBe("in-contact");
  });

  test('Home is their own book and their day, nothing about the pool or the team; the card says "to you"', async () => {
    await mount("/");
    const text = container.textContent ?? "";
    expect(text).toContain("Hello, Anna");
    expect(text).toContain("My clients");
    expect(text).toContain("To contact");
    expect(text).toContain("New registrations");
    expect(text).not.toContain("In the pool");
    expect(text).not.toContain("Sales team");
    expect(text).not.toContain("Recent activity");
    expect(
      [...container.querySelectorAll("button")].some(
        (element) => element.textContent?.trim() === "Allocate",
      ),
    ).toBe(false);

    const mine = database
      .prepare("SELECT id FROM records WHERE owner_id = 'usr_anna' LIMIT 1")
      .get() as { id: string };
    await mount(`/clients/${mine.id}`);
    expect(container.textContent).toContain("Allocated to you");
    // The owner is hers to read, not to change.
    expect(container.querySelector('output[aria-label="Owner"]')?.textContent).toContain("Anna");
    expect(container.querySelector('button[aria-label="Owner"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Driving the application
// ---------------------------------------------------------------------------

async function signInAs(userId: string): Promise<void> {
  const token = randomToken();
  database.run(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    [
      `ses_${userId}_${Date.now()}_${Math.random()}`,
      userId,
      await hashToken(token),
      Date.now() + 60_000,
      Date.now(),
    ],
  );
  cookie = `heyo_crm_session=${token}`;
}

/** The signed-in panel, as `main.tsx` composes it, at a path. */
async function mount(path: string): Promise<void> {
  window.history.replaceState({}, "", `/api/heyo-crm/admin${path}`);

  const [{ App }, { PanelProvider }, { RouterProvider }, { ConfirmProvider }, { api }] =
    await Promise.all([
      import("../src/app/app"),
      import("../src/app/lib/panel"),
      import("../src/app/lib/router"),
      import("../src/app/components/confirm"),
      import("../src/app/lib/api"),
    ]);
  const [config, session] = await Promise.all([
    api.get<never>("/panel"),
    api.get<never>("/auth/session"),
  ]);

  await act(async () => {
    root.render(
      // Keyed by the path and the caller: the router reads `location` once,
      // when it mounts, exactly as a fresh page load would, and a second
      // mount as somebody else must start the provider's state afresh.
      <PanelProvider
        key={`${sessionKey(session)}:${path}:${Math.random()}`}
        config={config}
        initialSession={session}
      >
        <RouterProvider>
          <ConfirmProvider>
            <App />
          </ConfirmProvider>
        </RouterProvider>
      </PanelProvider>,
    );
  });
  await settle();
}

function sessionKey(session: unknown): string {
  return (session as { actor: { id: string } | null }).actor?.id ?? "nobody";
}

/** Lets the effects that fetch finish before anything is asserted. */
async function settle(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function palette(): Element | null {
  return document.querySelector('[data-slot="command"]');
}

function dialog(): Element | null {
  return document.querySelector('[data-slot="dialog"]');
}

function button(label: string): HTMLElement {
  const match = [...container.querySelectorAll("button")].find((element) =>
    element.textContent?.trim().toLowerCase().includes(label.toLowerCase()),
  );
  if (!match) {
    throw new Error(
      `No button labelled "${label}". Found: ${[...container.querySelectorAll("button")].map((element) => element.textContent?.trim()).join(" | ")}`,
    );
  }
  return match as unknown as HTMLElement;
}

/**
 * A button inside a dialog, which is portalled to `<body>` rather than into
 * the panel's container — so the confirmation this panel asks before
 * anything destructive cannot be found by looking inside the screen.
 */
function dialogButton(label: string): HTMLElement {
  const open = dialog();
  if (!open) throw new Error(`No dialog open; wanted "${label}".`);
  const match = [...open.querySelectorAll("button")].find((element) =>
    element.textContent?.trim().toLowerCase().includes(label.toLowerCase()),
  );
  if (!match) {
    throw new Error(
      `No dialog button labelled "${label}". Found: ${[...open.querySelectorAll("button")].map((element) => element.textContent?.trim()).join(" | ")}`,
    );
  }
  return match as unknown as HTMLElement;
}

function link(href: string): HTMLElement {
  const match = [...container.querySelectorAll("a")].find(
    (element) => element.getAttribute("href") === href,
  );
  if (!match) throw new Error(`No link to "${href}".`);
  return match as unknown as HTMLElement;
}

function input(label: string): HTMLElement {
  const element = findControl(container, label);
  if (!element) throw new Error(`No input labelled "${label}".`);
  return element as unknown as HTMLElement;
}

/** A control by its `aria-label`, for the selects Base UI labels that way. */
function control(label: string): HTMLElement {
  const element =
    container.querySelector(`[aria-label="${label}"]`) ?? findControl(container, label);
  if (!element) throw new Error(`No control labelled "${label}".`);
  return element as unknown as HTMLElement;
}

/** The whole pointer sequence: Base UI controls commit on `pointerup`. */
async function click(element: HTMLElement): Promise<void> {
  // `cancelable`, or happy-dom follows an anchor's `href` no matter what
  // the panel's `Link` did with `preventDefault` — a full navigation the
  // unsaved-changes guard could never have intercepted.
  const init = { bubbles: true, cancelable: true };
  await act(async () => {
    element.dispatchEvent(new window.PointerEvent("pointerdown", init));
    element.dispatchEvent(new window.MouseEvent("mousedown", init));
    element.dispatchEvent(new window.PointerEvent("pointerup", init));
    element.dispatchEvent(new window.MouseEvent("mouseup", init));
    element.dispatchEvent(new window.MouseEvent("click", init));
  });
  await settle();
}

/** One key on one element, the way React hears it: a bubbling keydown. */
async function press(
  element: HTMLElement,
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    element.dispatchEvent(
      new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
  await settle();
}

async function pressEscape(): Promise<void> {
  await act(async () => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
}

/**
 * Types, the way React notices.
 *
 * Assigning `.value` bypasses React's value tracker and the change is
 * swallowed; going through the prototype's setter and dispatching `input`
 * is what a keystroke actually looks like to it.
 */
async function typeInto(element: HTMLElement, value: string): Promise<void> {
  const prototype =
    element.tagName === "TEXTAREA"
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await settle();
}
