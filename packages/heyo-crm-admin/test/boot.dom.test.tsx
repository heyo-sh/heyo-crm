import { GlobalRegistrator } from "@happy-dom/global-registrator";

// The panel reads `document` while its modules are evaluated, so the DOM has
// to exist before the first import of the application.
GlobalRegistrator.register({ url: "http://crm.test/api/heyo-crm/admin" });

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { act as actType } from "react";
import type { Root } from "react-dom/client";

import { hashToken, randomToken } from "../../heyo-crm/src/auth/crypto";
import { heyoCrm } from "../../heyo-crm/src/config";
import { sqlite } from "../../heyo-crm/src/db/sqlite";
import type { CrmInstance } from "../../heyo-crm/src/types/instance";
import { findControl } from "./controls";

/**
 * The panel's first screen, against the real engine.
 *
 * Nothing is stubbed: a real `heyoCrm()` on SQLite, a real `crm.handler`
 * behind `fetch`, and the actual React screens driven through DOM events.
 * What is proven is the contract between `GET /panel`, `GET /auth/session`
 * and what the panel draws for nobody, for a salesperson and for an
 * administrator — the three states every later screen inherits.
 */

const database = new Database(":memory:");
const adapter = sqlite(database);

let crm: CrmInstance;
let root: Root;
let container: HTMLElement;
let act: typeof actType;
let cookie = "";

beforeAll(async () => {
  ({ act } = await import("react"));
  const { createRoot } = await import("react-dom/client");

  crm = heyoCrm({ database: () => adapter, admin: { path: "/admin", title: "Acme CRM" } });
  const built = await crm.database();
  // Every migration: the sidebar's Data tree is the models, and the
  // built-in Clients model arrives with 0001.
  const directory = join(import.meta.dirname, "../../heyo-crm/migrations");
  const files = (await Array.fromAsync(new Bun.Glob("*.sql").scan(directory))).sort();
  for (const file of files) {
    await built.applyMigration({
      id: file.replace(/\.sql$/, ""),
      content: await readFile(join(directory, file), "utf8"),
    });
  }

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
});

afterAll(async () => {
  await act(async () => root.unmount());
  await crm.close();
  await GlobalRegistrator.unregister();
});

describe("the panel at the door", () => {
  test("on an empty installation it offers the first account at /register, and the mismatch is checked on submit", async () => {
    await mountSignIn("/clients");
    expect(container.textContent).toContain("Nobody has claimed this CRM yet");
    expect(container.textContent).not.toContain("Sign in with the email");
    // Wherever you came in, the address says what this screen is.
    expect(window.location.pathname).toBe("/api/heyo-crm/admin/register");

    await typeInto(input("Email"), "owner@acme.test");
    await typeInto(input("Password"), "correct-horse-battery");
    await typeInto(input("Repeat password"), "correct-horse");
    expect(container.textContent).not.toContain("The two passwords are not the same");

    await click(button("Create the administrator"));
    expect(container.textContent).toContain("The two passwords are not the same");

    await typeInto(input("Repeat password"), "correct-horse-battery");
    expect(container.textContent).not.toContain("The two passwords are not the same");
  });

  test("once an account exists the offer is withdrawn: /register is the sign-in form and leaves the address bar", async () => {
    const now = Date.now();
    database.run(
      `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('usr_owner', 'owner@acme.test', 'Owner', 'admin', 'active', ?, ?)`,
      [now, now],
    );
    await mountSignIn("/register");
    expect(container.textContent).not.toContain("Nobody has claimed this CRM yet");
    expect(container.textContent).toContain("Sign in with the email");
    expect(input("Email")).toBeTruthy();
    expect(button("Sign in")).toBeTruthy();
    expect(window.location.pathname).toBe("/api/heyo-crm/admin");

    // A wrong password is the server's sentence, under the form.
    await typeInto(input("Email"), "owner@acme.test");
    await typeInto(input("Password"), "not-the-password");
    await click(button("Sign in"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Invalid email or password",
    );
  });

  test("an invitation link names the invitee and the role, checks the passwords, and a dead link is one sentence", async () => {
    const owner = {
      id: "usr_owner",
      source: "session" as const,
      role: "admin" as const,
      permissions: ["*"],
    };
    const invite = await crm.auth.users.invite({
      email: "anna@acme.test",
      role: "sales",
      name: "Anna",
      actor: owner,
      origin: "http://crm.test",
    });
    expect(invite.url).toBe(
      `http://crm.test/api/heyo-crm/admin/invite?token=${encodeURIComponent(invite.token)}`,
    );

    await mountSignIn(`/invite?token=${encodeURIComponent(invite.token)}`);
    const text = container.textContent ?? "";
    expect(text).toContain("You were invited to");
    expect(text).toContain("anna@acme.test");
    expect(text).toContain("sales");
    // The email and the role are facts, not fields.
    expect(findControl(container, "Email")).toBeNull();
    expect(findControl(container, "Role")).toBeNull();
    expect(input("Name")).toBeTruthy();

    await typeInto(input("Password"), "anna-anna-anna");
    await typeInto(input("Repeat password"), "anna-anna-ann");
    await click(button("Join"));
    expect(text).not.toContain("The two passwords are not the same");
    expect(container.textContent).toContain("The two passwords are not the same");
    // Nothing was sent: the account is still invited.
    expect(
      database.prepare("SELECT status FROM users WHERE email = 'anna@acme.test'").get(),
    ).toEqual({ status: "invited" });

    // A link that was voided reads as dead, with a way out.
    await crm.auth.users.invite({
      email: "anna@acme.test",
      role: "sales",
      actor: owner,
      origin: "http://crm.test",
    });
    await mountSignIn(`/invite?token=${encodeURIComponent(invite.token)}`);
    expect(container.textContent).toContain("This invitation cannot be used");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("already been used");
    expect(button("Go to sign-in")).toBeTruthy();
    database.run("DELETE FROM users WHERE email = 'anna@acme.test'");
  });

  test("a reset link names the account and asks only for the new password", async () => {
    const now = Date.now();
    database.run(
      `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('usr_reset', 'reset@acme.test', 'Resetter', 'sales', 'active', ?, ?)`,
      [now, now],
    );
    const owner = {
      id: "usr_owner",
      source: "session" as const,
      role: "admin" as const,
      permissions: ["*"],
    };
    const link = await crm.auth.password.requestReset({
      userId: "usr_reset",
      actor: owner,
      origin: "http://crm.test",
    });
    await mountSignIn(`/reset-password?token=${encodeURIComponent(link.token)}`);
    expect(container.textContent).toContain("A new password for");
    expect(container.textContent).toContain("reset@acme.test");
    expect(findControl(container, "Name")).toBeNull();
    expect(input("Password")).toBeTruthy();
    expect(input("Repeat password")).toBeTruthy();
    expect(button("Set password")).toBeTruthy();
    database.run("DELETE FROM users WHERE id = 'usr_reset'");
  });

  test("an administrator's session draws the CMS's sidebar: Home, the Data tree, one Settings row", async () => {
    await signInAs("usr_owner");
    await mountApp();
    const text = container.textContent ?? "";
    const sidebar = container.querySelector('[data-slot="sidebar-content"]')?.textContent ?? text;
    for (const label of ["Home", "Data", "Clients", "Settings"]) {
      expect(sidebar).toContain(label);
    }
    // Imports live under a model's table and the administrative places
    // inside Settings, not as rows of their own.
    for (const absent of ["Imports", "Webhooks", "Models"]) {
      expect(sidebar).not.toContain(absent);
    }
    expect(text).toContain("Hello, Owner");
    // The search is a button, not an input, carrying the chord that opens
    // the palette.
    expect(text).toContain("Search");
    // Links are real anchors under the mount point, so middle-click works.
    const links = [...container.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href"));
    expect(links).toContain("/api/heyo-crm/admin");
    expect(links).toContain("/api/heyo-crm/admin/clients");
    expect(links).toContain("/api/heyo-crm/admin/settings");
  });

  test("a salesperson's session draws only their three entries", async () => {
    const now = Date.now();
    database.run(
      `INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('usr_anna', 'anna@acme.test', 'Anna', 'sales', 'active', ?, ?)`,
      [now, now],
    );
    await signInAs("usr_anna");
    await mountApp();
    const text = container.textContent ?? "";
    expect(text).toContain("Home");
    expect(text).toContain("My clients");
    expect(text).toContain("To contact");
    expect(text).toContain("New registrations");
    for (const hidden of [
      "Imports",
      "Sales team",
      "Unmatched events",
      "Webhooks",
      "Models",
      "Settings",
    ]) {
      expect(text).not.toContain(hidden);
    }
    expect(text).toContain("Hello, Anna");
  });
});

// ---------------------------------------------------------------------------
// Driving the application
// ---------------------------------------------------------------------------

async function signInAs(userId: string): Promise<void> {
  const token = randomToken();
  const now = Date.now();
  database.run(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
    [`ses_${userId}_${now}`, userId, await hashToken(token), now + 60_000, now],
  );
  cookie = `heyo_crm_session=${token}`;
}

/** The sign-in screen, rendered the way `main.tsx` renders it for nobody. */
async function mountSignIn(path = "/"): Promise<void> {
  cookie = "";
  window.history.replaceState({}, "", `/api/heyo-crm/admin${path === "/" ? "" : path}`);
  const [{ SignIn }, { api }] = await Promise.all([
    import("../src/app/screens/sign-in"),
    import("../src/app/lib/api"),
  ]);
  const config = await api.get<never>("/panel");
  await act(async () => {
    // Keyed, so each mount reads the address afresh as a page load would.
    root.render(<SignIn key={`${path}:${Math.random()}`} config={config} />);
  });
  await settle();
}

/** The signed-in panel, as `main.tsx` composes it. */
async function mountApp(): Promise<void> {
  const [{ App }, { PanelProvider }, { RouterProvider }, { api }] = await Promise.all([
    import("../src/app/app"),
    import("../src/app/lib/panel"),
    import("../src/app/lib/router"),
    import("../src/app/lib/api"),
  ]);
  const [config, session] = await Promise.all([
    api.get<never>("/panel"),
    api.get<never>("/auth/session"),
  ]);
  window.history.replaceState({}, "", "/api/heyo-crm/admin");
  await act(async () => {
    root.render(
      <PanelProvider key={sessionKey(session)} config={config} initialSession={session}>
        <RouterProvider>
          <App />
        </RouterProvider>
      </PanelProvider>,
    );
  });
  await settle();
}

/**
 * A second mount as somebody else must start the provider's state afresh
 * rather than keep the previous person's, so the provider is keyed by the
 * caller.
 */
function sessionKey(session: unknown): string {
  return (session as { actor: { id: string } | null }).actor?.id ?? "nobody";
}

async function settle(): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function button(label: string): HTMLElement {
  const match = [...container.querySelectorAll("button")].find((element) =>
    element.textContent?.trim().toLowerCase().includes(label.toLowerCase()),
  );
  if (!match) throw new Error(`No button labelled "${label}".`);
  return match as unknown as HTMLElement;
}

function input(label: string): HTMLElement {
  const element = findControl(container, label);
  if (!element) throw new Error(`No input labelled "${label}".`);
  return element as unknown as HTMLElement;
}

/** The whole pointer sequence: Base UI controls commit on `pointerup`. */
async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
    element.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
    element.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true }));
    element.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await settle();
}

async function typeInto(element: HTMLElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
