---
"@heyo-sh/heyo-crm": minor
"@heyo-sh/heyo-crm-admin": minor
"@heyo-sh/create-heyo-crm": minor
---

First release of Heyo CRM: a CRM for a sales team working a SaaS funnel, on
React Router, Cloudflare Workers and D1.

The engine (`@heyo-sh/heyo-crm`): `heyoCrm()` with validated configuration,
one HTTP handler with a generated OpenAPI document, D1 and SQLite adapters
with an all-or-nothing `batch()`, the transactional outbox, jobs on cron and
Queues, and the `heyo-crm migrate | status | seed` CLI.

- **Accounts.** The first account registers at `/register` and is the
  administrator; everybody else joins by a single-use invitation link. Two
  roles, `admin` and `sales`, with per-person access (`edit` / `read`) and
  scope (`own` / `all`). Sign-in lockout, password change and reset links,
  deactivation that ends every session, and the last administrator protected
  in SQL.
- **Models as rows.** Models and fields are defined in the panel without
  DDL: thirteen field types including relations and team members, schema
  changes checked against the data first, a `revision` that refuses stale
  writes. Clients is built in, with a locked owner field.
- **Records.** Server-side filters, sort, search and paging; row-level
  access for salespeople; optimistic versions; a timeline per record; bulk
  archive and restore over a page or every match.
- **CSV imports.** Upload to R2, mapping, a preview that writes nothing,
  skip or update policies, processing in queue batches that are idempotent
  per row, a report with reasons and a retention sweep.
- **Allocation.** Exactly N clients or none — assign, reassign, release —
  in one `batch()` guarded by a CHECK constraint and an idempotency key, with
  a history and a sales overview.
- **The SaaS integration.** API keys, `POST /v1/events` matched by external
  id then email with an Unmatched queue, `/v1/clients` lookups and upserts,
  and signed webhooks (`client.assigned`, `.reassigned`, `.unassigned`,
  `.updated`, `.archived`) delivered through the outbox with retries,
  replay and `verifySignature`.
- **Activity.** The audit trail, read back with filters.

The panel (`@heyo-sh/heyo-crm-admin`): one bundle with no runtime
dependencies, configured at runtime by `GET /panel` — the shell with ⌘K,
records tables and cards, the schema editor, the import wizard, the
allocation dialog, Home for administrators and salespeople, and Settings
(Team, Models, API keys, Events, Webhooks, Activity).

The generator (`@heyo-sh/create-heyo-crm`): `npm create @heyo-sh/heyo-crm`
writes a React Router project on Cloudflare Workers with D1, R2, Queues,
cron triggers, a staging environment and a deployment runbook.
