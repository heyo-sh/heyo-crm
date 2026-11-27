import { heyoCrm } from "@heyo-sh/heyo-crm";
import { adminAssets } from "@heyo-sh/heyo-crm-admin";
import { crmUsers } from "@heyo-sh/heyo-crm/auth";
{{CONFIG_IMPORTS}}

/**
 * The CRM. One file, and the only one that describes it.
 *
 * Everything a deployment decides is here: where the data lives, where
 * import files go, which queue processes them, where the secrets come from.
 * What is deliberately *not* here is the data model. Clients, their fields
 * and any model you add are created in the panel and stored in D1, so a new
 * field is a click and not a deploy.
 *
 * The file is in two halves. First the platform — the bindings a Worker
 * hands over at request time, and the same names read from `.dev.vars` or
 * the local Wrangler state when the CLI runs on your machine. Then the CRM
 * itself, which does not differ between the two.
 */

// ---------------------------------------------------------------------------
// The platform
// ---------------------------------------------------------------------------

{{PLATFORM_CONFIG}}

{{DATABASE_CONFIG}}

// ---------------------------------------------------------------------------
// The CRM
// ---------------------------------------------------------------------------

export const crm = heyoCrm({
  database,

  // The panel, served from the same route as the API: there is no second
  // deployment and no CORS to configure. The first account registered
  // becomes the administrator and registration closes behind it.
  admin: {
    path: "/admin",
    title: "{{PROJECT_NAME}}",
    assets: adminAssets(),
    auth: crmUsers({
      session: { expiresIn: "7d" },
      // Wrong passwords tolerated for one account inside the window before
      // sign-in answers 429 (four times as many from one address). Failed
      // attempts are audit lines, so the count is also the history.
      signIn: { maxAttempts: 5, lockWindow: "15m" },
      // Invitation and reset links are single-use and expire.
      invites: { expiresIn: "7d" },
      passwordReset: { expiresIn: "1h" },
      // Keys for your SaaS. A key is narrowed to its scopes and can never
      // allocate clients, change a role or issue another key.
      apiKeys: { enabled: true, scopes: ["clients:read", "clients:write", "events:write"] },
    }),
  },

  // How the CRM and your SaaS talk to each other: `POST /v1/events` in,
  // signed webhooks out. The contract is at `/api/heyo-crm/openapi.json`.
  integration: {
    // An event about a client the CRM has never seen creates one in the
    // pool. Set to false to send such events to Unmatched instead.
    createClientsFromEvents: true,
    // The client fields the SaaS may write with `PUT /v1/clients/:id` and
    // read back. Never the owner, the salesperson's status or the notes.
    apiFields: ["name", "email", "phone", "company"],
    // Requests per key per window on `/v1/*` (counted per Worker isolate).
    rateLimit: { requests: 600, window: "1m" },
    // Encrypts webhook secrets at rest. `wrangler secret put ENCRYPTION_KEY`
    // in production; `.dev.vars` locally. Without it, no webhook can be
    // subscribed, and the Webhooks screen says so.
    encryptionKey: () => secret("ENCRYPTION_KEY"),
  },

  // CSV imports: the file is private in R2, the rows are processed in
  // batches from the queue, and both are deleted after the retention window.
  imports: {
    maxFileSize: "10mb",
    maxRows: 10_000,
    retention: "7d",
    files,
    queue,
  },
});
