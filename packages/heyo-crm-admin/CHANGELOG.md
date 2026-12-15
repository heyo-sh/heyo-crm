# @heyo-sh/heyo-crm-admin

## 0.1.1

### Patch Changes

- 20c9de7: Publish through npm trusted publishing, with provenance attestations.
- Updated dependencies [20c9de7]
  - @heyo-sh/heyo-crm@0.1.1

## 0.1.0

### Minor Changes

- 95ceb2b: Change the ticked rows instead of allocating them. The selection bar of a
  records table offers **Change** in place of **Allocate N**: one dialog to set
  any field — a status, a next contact, a team member, the owner — on every
  ticked record or on everything the table matches, with another field added if
  one change is several. A salesperson may tick and change their own book;
  archiving stays the administrator's.

  The engine's `POST /clients/bulk` (and `/records/:slug/bulk`) takes
  `{ action: "update", data }`: the fields are read as a record's own `PATCH`
  reads them, each record gets only the values it does not already have — with
  its version guarded, a timeline line with before and after and a `.updated`
  event — and a record that already has them is skipped, so looping on
  `remaining` over "all matching" ends. A unique field cannot be set to one value
  on many records. The owner field is an administrator's session's and moves
  the records as allocations, one batch per previous owner, with the same
  history and webhooks as the Allocate dialog. **Allocate** in the table's bar
  — a number from the whole result — is unchanged.

- 95ceb2b: Columns changed in the table. A model now has `editableColumns` — the fields
  its table lets you change in the row, without opening the record: a client's
  status picked from a select in the row, a note written in a popover. An
  administrator chooses them in the table's Columns menu (**Changed in the
  table**) or with `PATCH /models/:id`. The save is the record's own `PATCH` of
  that one field, with the row's version and the model's revision, so a stale
  row is refused rather than written over and a field read-only to somebody
  stays read-only. Clients start with `status`; the lifecycle and the external
  id are never editable.

  The column is added by migration `0001_editable_columns`, applied with the
  others by `heyo-crm migrate` (or `wrangler d1 migrations apply`).

- 95ceb2b: First release of Heyo CRM: a CRM for a sales team working a SaaS funnel, on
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

### Patch Changes

- Updated dependencies [95ceb2b]
- Updated dependencies [95ceb2b]
- Updated dependencies [95ceb2b]
  - @heyo-sh/heyo-crm@0.1.0
