# {{PROJECT_NAME}}

A Heyo CRM: your sales team's clients, allocated from a shared pool, kept in
step with what those clients do in your SaaS. React Router on Cloudflare
Workers, with D1 for data, R2 for import files and Queues for import
processing.

## Run it

```bash
{{PACKAGE_MANAGER_RUN}} dev
```

`dev` applies the pending migrations to the local D1 under `.wrangler/` and
starts the dev server inside workerd, with the same bindings the deployed
Worker gets. Open <http://localhost:5173/> — it redirects to the panel.

**Register the first account right away.** On an installation with no
accounts the panel offers to create one; that account is the administrator,
and the form closes behind it. There is no default login and no shared
password. `GET /api/heyo-crm/health` answers `"setup": "pending"` until the
administrator exists and `"done"` afterwards.

## Scripts

| Script              | What it does                                                |
| ------------------- | ----------------------------------------------------------- |
| `dev`               | local migrations, then the dev server                       |
| `build`             | production build                                            |
| `start`             | production build, then the built Worker on `wrangler dev`   |
| `typecheck`         | React Router typegen and `tsc`                              |
| `db:migrate`        | apply pending migrations to the **local** D1                |
| `db:migrate:remote` | apply them to the **deployed** D1 (never run automatically) |
| `db:status`         | applied, pending and modified migrations                    |
| `seed`              | run `heyo-crm.seed.ts`                                      |
| `deploy`            | build and `wrangler deploy`                                 |
| `cf-typegen`        | `wrangler types` for the bindings                           |

## Where things are

- `heyo-crm.config.ts` — the one file that describes this CRM: database,
  bindings, secrets, panel, limits. The data model is **not** here; it is
  created in the panel and stored in D1.
- `app/routes/api.heyo-crm.$.ts` — the one route that mounts the CRM. It
  never changes.
- `workers/app.ts` — the Worker: `fetch` for requests, `scheduled` for the
  cron, `queue` for import processing.
- `wrangler.json` — bindings (`DB`, `FILES`, `JOBS`), the cron triggers and
  the dead letter queue.
- `migrations/` — the system tables, applied in order with a checksum.
  Models you create in the panel never add files here.

## Working the pool

Import a CSV (**Data → Clients → Import**: map the columns, then choose
whether clients you already have are left alone or overwritten) or add
clients by hand: new clients have no owner and sit in the pool. Invite the
sales team (**Settings → Team**), and set what each person may do there:
edit or read only, their own clients or all of them, or no access.
Then, on **Clients** — the whole table, one import's records, or a
filtered result —
press **Allocate**, choose the person and the number: exactly that many go
to them, oldest first, or none at all if the pool moved in the meantime.
Reassigning and releasing are the same dialog with the current owner
named. Exactly the clients you tick are moved by changing their **Owner**:
**Change** on the selection bar, then Owner and the person (or nobody, for
the pool) — one client the same way from its card. **Home** shows each
person's book counted by the database and every batch in the activity; your
SaaS hears about each move as `client.assigned`, `client.reassigned` or
`client.unassigned` through the webhooks you subscribe below.

A client's **Status** is changed right in the table: click it in the row
and pick the new one, without opening the card. Tick several rows and
press **Change** to set any field — the status, the next contact, the
owner — on all of them at once; a salesperson can do it on their own book. The table's **Columns**
menu (an administrator's) chooses which other columns can be changed the
same way — **Notes**, say — under **Changed in the table**.

## Connecting your SaaS

Once an administrator exists:

1. **Settings → API**: create a key with `events:write` and `clients:read`
   and paste it into your SaaS's secrets. The key is shown once; **Rotate**
   issues a new one and revokes the old in the same breath.
2. **Settings → Webhooks**: add your SaaS's endpoint and a secret of at
   least 16 characters, paste the same secret into the SaaS, press **Send
   test** and check the log shows `200`. This needs `ENCRYPTION_KEY` in
   `.dev.vars` (locally) or as a Worker secret (production).
3. From your SaaS, report what a client did:

```ts
await fetch("https://crm.example.com/api/heyo-crm/v1/events", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.CRM_API_KEY}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    id: `signup:${user.id}`, // stable → safe to retry
    type: "registered",
    occurred_at: new Date().toISOString(),
    client: { external_id: user.id, email: user.email },
  }),
});
```

`registered`, `activated`, `subscribed` and `churned` move the client's
lifecycle; any other type is a line on the client's card. The client is
found by `external_id`, then by email (which pins the id to it); a client
the CRM has never seen is created in the pool, and an event that cannot be
matched — the id says one client, the email another — waits in **Settings →
Events** for you to attach, create or dismiss, and Home says so while it
does. Nothing is merged on its own.

4. Read who looks after a client from the SaaS: `GET
/api/heyo-crm/v1/clients/<external_id>` or `?email=` answers `owner:
{ id, name, email } | null`, the `lifecycle` and the salesperson's
   `status`. `PUT /api/heyo-crm/v1/clients/<external_id>` keeps the contact
   details current — the fields in `integration.apiFields`, never the owner,
   the status or the notes.

Webhooks the CRM sends — `client.assigned`, `client.reassigned`,
`client.unassigned`, `client.updated`, `client.archived` — carry the
client, the owner and the previous owner, and are signed with
`x-heyo-signature`. In the SaaS:

```ts
import { verifySignature } from "@heyo-sh/heyo-crm/webhooks";

const body = await request.text();
const ok = await verifySignature({
  body,
  header: request.headers.get("x-heyo-signature") ?? "",
  secret: process.env.CRM_WEBHOOK_SECRET,
});
if (!ok) return new Response("bad signature", { status: 401 });
const event = JSON.parse(body); // { id, type, client, owner, previous_owner }
// Deduplicate on event.id: a retry and a replay carry the same one.
```

A receiver that is down is retried five times with backoff; after that
the delivery is parked as failed in **Settings → Webhooks**, where
**Replay** sends it again. The full contract is at
`GET /api/heyo-crm/openapi.json`.

Deploying — and staging, backups and rollback — is described in
[DEPLOYMENT.md](./DEPLOYMENT.md).
