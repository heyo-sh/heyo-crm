# @heyo-sh/heyo-crm

The Heyo CRM engine. Mounted from one React Router route, served by one
Cloudflare Worker, backed by D1.

```ts
import { heyoCrm } from "@heyo-sh/heyo-crm";
import { crmUsers } from "@heyo-sh/heyo-crm/auth";
import { adminAssets } from "@heyo-sh/heyo-crm-admin";

export const crm = heyoCrm({
  database,
  admin: {
    path: "/admin",
    title: "Acme CRM",
    assets: adminAssets(),
    auth: crmUsers(),
  },
});
```

Entry points: `/auth`, `/d1`, `/sqlite`, `/react-router`, `/jobs`,
`/webhooks`, `/migrations`, `/query`, `/http`, `/types`. The CLI is
`heyo-crm migrate | status | seed`.

## Accounts

Email and password, sessions in D1, two roles — `admin` and `sales` — and
no registration. The first account is created from the panel's `/register`
screen (`POST /auth/setup`) and is the administrator; the route answers
`409` the moment any account exists, counted by the statement that inserts
it, so two browsers racing for it cannot both win. `GET /health` says
`setup: pending` until then. Every later account is an invitation: an
administrator calls `POST /users/invite` and is handed a single-use,
expiring link — the CRM never sends email. Password resets work the same
way (`POST /users/:id/reset-password`). Deactivation ends every session at
once; the last active administrator cannot be deactivated or demoted, and
that rule is in the SQL, not in a check before it. Too many wrong passwords
for one account or from one address is a `429` with `Retry-After`, counted
from the audit trail.

A salesperson's access is set per person (`PATCH /users/:id`, or with the
invitation): `access` is `edit` or `read` — a read-only salesperson keeps
the reads and loses every write — and `scope` is `own` (the records they
own) or `all` (every live record). Both apply on the person's next request;
neither lets anybody move a record between people, which stays the
administrator's. An administrator is always `edit` and `all`. No access at
all is a deactivated account. `GET /members` lists the active accounts by
name — what a team member field offers — and a salesperson may read it.

`crmUsers()` holds the knobs: `session.expiresIn`, `password.minLength`,
`signIn.maxAttempts` / `signIn.lockWindow`, `invites.expiresIn`,
`passwordReset.expiresIn`, `apiKeys`.

## Models and records

Models are rows, not tables. An administrator creates one in the panel —
or with `POST /models` — adds fields of thirteen types (text, long text,
number, yes/no, date, date-time, email, phone, URL, select, multi-select,
relation to another model, team member) and it is usable at once, without a
deploy:
every record of every model lives in `records` with its values as JSON,
unique and indexed values mirrored into `record_values`, relations in
`record_relations`. Nothing a user types ever reaches a `CREATE` statement.
The built-in Clients model is seeded by the migration and is editable like
the others, except that the fields the product reads by name are `locked`.

The owner is a field. One team member field per model may be its owner
(`options.owner`, always named `owner_id`); its value is kept in the
record's `owner_id` column, which is what a salesperson's row-level access,
the pool, allocation and the webhooks read. Clients ships with one, locked,
labelled Owner. Setting it — on a create or in a `PATCH`, as
`data.owner_id` by user id or email, or as `owner_id` beside `data` — is an
administrator's, and is an allocation of that one record: a batch in the
history, a timeline line and a `client.assigned`, `.reassigned` or
`.unassigned` event, committed with the rest of the save. A salesperson's
own new record is simply theirs. Team members are never a column of an
import.

A schema change is checked against the data first: `required` over records
with no value, `unique` over duplicates, a type the stored values cannot be
read as, a select choice still in use — each is a `409` saying what is in
the way, and nothing is half-made. Archiving a field or a model keeps every
value; removing is a second, separate step. Every change bumps the model's
`revision`, and a write that carries an older `schemaRevision` is refused.

A model's table shows its `defaultColumns`, and `editableColumns` names
the ones the panel lets you change in the row itself — a status picked, a
note written — without opening the record (`PATCH /models/:id`, or the
table's Columns menu). Presentation only: the write is the record's own
`PATCH` of that one field, with its version and every access rule, so a
field read-only to somebody stays read-only in the table. Clients start
with `status`; the lifecycle and the external id are never editable.

Records are `GET|POST /clients`, `GET|PATCH|DELETE /clients/:id`,
`POST /clients/:id/archive|restore`, and the same under
`/records/:slug` for every other model. A table is filtered, sorted and
counted by the engine (`?filter=[{"field","op","value"}]`, `?sort`,
`?search`, `?owner`, `?archived`, `?view`, `?import`), never by the
browser. A
`sales` actor's every query carries `owner_id = me AND archived_at IS NULL`,
so a colleague's record is a `404` and never in a count; a relation can
only point at records the caller may read. A save carries `version` and is
refused with `version_conflict` when the record moved; the record, its
typed values, its relations and its outbox event are one `batch()`.

The same engine is the typed local API: `crm.models` and `crm.records`,
with the same actor and the same rules as the routes.

## Clients and imports

Every record has a timeline — `GET /clients/:id/timeline` — with a line
per thing that happened: created, imported, fields changed (before and
after for a choice, a date, a number or a switch; only the name for a note
or an email), archived, restored, the allocations and the SaaS's events.
Lines are written inside the batch that caused them and deleted with the
record; a note's text is never copied into one.

`POST /clients/bulk` archives, restores or changes — by `ids`, every one
of which has to be the caller's or nothing is written, or by `all`, the
same query parameters a table takes, run against the whole result in
batches (a thousand archived, a hundred changed) with `remaining` saying
what is left. One `batch()` per call: the rows, a timeline line and an
event per record, and the audit line. `{ action: "update", data }` sets
the same fields on every record, read as a record's own `PATCH` reads
them, and skips a record that already has the values — which is also why
looping on `remaining` ends. A unique field cannot be given one value on
many records; the owner field is an administrator's and moves the records
as allocations, one batch per previous owner, with their webhooks.

A **CSV import** writes records into one model and nothing else. It is
`POST /imports`
(multipart, up to `imports.maxFileSize` and `imports.maxRows`, parsed and
counted before it is stored privately in R2), `PATCH /imports/:id` for the
mapping (column → field or `external_id`; never the owner) and the policy
for records that already exist: `{ duplicates: "skip" }` leaves them alone
(a row matching by any unique value is skipped), `{ duplicates: "update",
matchField, create?, emptyCells? }` overwrites the mapped fields of the
record found by one unique field — never the owner, the lifecycle, an
unmapped field or an archived record — with `create: false` for an import
that only corrects what exists and `emptyCells: "clear"` for a file whose
blank cells empty the field. Then `GET /imports/:id/preview` (the first
rows read through the mapping, writing nothing), `POST /imports/:id/run`
(refused with `schema_conflict` when the model moved, or when a required
field is unmapped and new records would be made) and the queue:
`import.batch` messages of a hundred rows, each row one `batch()` holding
the record, its timeline line, its event and its result row keyed by
`(import_id, row_number)` — so a redelivered message never makes a second
record. The result (`GET /imports/:id`, `/rows`, `/report`) tells
`completed` from `completed_with_errors` from `failed`; a failed job is
resumed from its checkpoint; `GET /clients?import=<id>` is the records it
created or updated, read from its rows. Reasons name a field and a rule, never a cell; the report is
safe to open in a spreadsheet; the `file-retention` job deletes the file
and the report after `imports.retention` and keeps the counts. Without
`imports.files` and `imports.queue` the routes answer `503
imports_unavailable`.

## Allocation

`POST /allocations` moves **exactly N clients or none**: `assign` from the
pool, `reassign` from one person to another, `release` back to the pool —
each with the old and the new owner named, never a silent take from a
colleague. The candidates are `count` (1–1000) from the whole result of a
scope (`search`, `filter`, `import`, `view`; `owner` and `archived` are the
kind's to decide) in `created_at, id` order, or exactly the `ids` named.
`POST /allocations/preview` counts them first and reserves nothing.

The operation is one `batch()`, which on D1 is the only transaction there
is, written so that both ways it can go wrong are SQL errors: the
candidates are selected and their eligibility (`owner_id IS NULL`, or `=
from`) checked inside the `UPDATE` that tags them with the batch id, the
batch row is inserted with `assigned` counted from the tagged rows under
`CHECK (assigned = requested)`, and the items, a timeline line per record,
an outbox event per record (`client.assigned`, `client.reassigned`,
`client.unassigned`, with `previous.owner_id`) and the audit line follow
as `INSERT … SELECT` from the same tag. Eighty eligible for a hundred
asked fails the CHECK, undoes the lot and answers `409 allocation_short`
with `details.available`; a recipient deactivated between the preview and
the commit fails a guard statement and answers `409 recipient_inactive`.
Two batches at once cannot be handed the same rows: D1 serialises writes
and the selection is in the writing statement. Named ids travel as one
JSON parameter through `json_each`, so a thousand are one batch under
D1's hundred-parameter limit.

The idempotency key (`idempotencyKey` in the body or an `Idempotency-Key`
header) is a UNIQUE column: the same key with the same request answers
the first batch with `200` and `replayed: true`; with a different request
it is `409 idempotency_conflict`; two concurrent requests with one key
make one batch. `GET /allocations` and `GET /allocations/:id` are the
history — who, when, from what scope, to whom, how many, and the ids —
and `GET /clients?batch=<id>` is a batch as a table. A key never
allocates: the routes and `crm.allocations` both need a session.

`GET /sales` is the sales overview: one row per salesperson — allocated,
in contact, registered (lifecycle past `lead`), paying, due (next contact
today or overdue), last activity — counted over the active clients in one
`GROUP BY`, with the pool for an administrator and only their own row,
and no pool, for a salesperson.

`GET /activity` is the audit trail read back — invitations and role
changes, sign-ins, imports, allocations, schema changes, keys and
webhooks, each written inside the write that caused it — newest first,
with the person named, narrowed by `only=` and `exclude=` action
prefixes, by `actor=` (a user's or a key's id) and by `since=` (an ISO
date and time). Administrators only (`activity:read`); `crm.activity.list()` is
the same call in code.

## The SaaS

Two directions. The SaaS **tells** the CRM what a client did; the CRM
**tells** the SaaS who looks after whom. Both are under `basePath`, and
`GET /openapi.json` is generated from the router, so every route below is
in it.

**Keys.** `POST /auth/api-keys` issues one and answers the value exactly
once; the row keeps a hash, a prefix and the last four characters.
`POST /auth/api-keys/:id/rotate` revokes the old key and issues the new
one in one batch; `DELETE /auth/api-keys/:id` revokes at once. Scopes
are `clients:read`, `clients:write`, `events:write`, and nothing else is
one: a key never allocates, never changes a role, never issues a key.
Every `/v1/*` call is logged without its payload, capped at
`integration.maxBodySize`, and counted against `integration.rateLimit`
per key.

**Events in.** `POST /v1/events` with `{ id, type, occurred_at, client:
{ external_id?, email? }, data? }`. `id` is unique per key: the same id
again is `200` with `replayed: true` and writes nothing. `registered`,
`activated`, `subscribed` and `churned` move the client's `lifecycle` to
the state of the newest such event _by `occurred_at`_ — decided in the
`UPDATE`'s own `WHERE`, so a delivery out of order never moves it
backwards — and any other type is a line on the timeline. The client is
matched by `external_id`, then by email (which pins the id to it); no
match creates a client in the pool when `integration.createClientsFromEvents`
is on, and otherwise waits for a decision (`GET /events?status=unmatched`;
`GET /events` is the whole log),
as does every conflict — the id says A and the email says B, or the only
match is archived. Nothing is merged on its own: an administrator
attaches the event to a client (`POST /events/:id/attach`), creates the
client from it (`/create-client`) or dismisses it (`/dismiss`), and an
attached event is processed by the same statements a matched one is.
The event's row, the lifecycle, the pinned id, the timeline line and the
`client.updated` outbox event are one `batch()`.

**Clients out.** `GET /v1/clients/:external_id` and
`GET /v1/clients?email=` answer the client as the SaaS may see it: the
fields in `integration.apiFields` (by default name, email, phone,
company), `lifecycle`, the salesperson's `status`, and `owner: { id, name,
email } | null`. `PUT /v1/clients/:external_id` writes those fields and
only those — `status`, the notes and the owner are refused with the
field named — and creates the client in the pool when it is new.

**Webhooks.** `POST /webhooks` subscribes a receiver (`https`, or a
local origin from `integration.allowedWebhookOrigins`) to any of
`client.assigned`, `client.unassigned`, `client.reassigned`,
`client.updated`, `client.archived`, with a secret stored encrypted under
`integration.encryptionKey` (`ENCRYPTION_KEY`) — without it the route
answers `503 encryption_key_missing`. A delivery is `{ id, type,
occurred_at, client: { id, external_id, email, name, lifecycle }, owner,
previous_owner, data? }`, signed `x-heyo-signature: t=<unix>,v1=<hmac>`
over `<t>.<body>`; `verifySignature` from `@heyo-sh/heyo-crm/webhooks` is
what the receiver calls. Delivery is the outbox's: the event is committed
with the change, `drainEvents()` (through `waitUntil` after a write, and
from the cron through `crmScheduled`) fans it out to one delivery row per
subscription and attempts it; a receiver that is down is retried by the
`webhook-retry` job with exponential backoff, five times, then the
delivery is `failed` and stays in the log. `GET /webhooks/deliveries`
is that log with the receiver's own response; `POST /webhooks/:id/test`
sends a signed `webhook.test` now; `POST /webhooks/deliveries/:id/retry`
is a new delivery of the same event id. Deleting a client for good
removes its events and blanks the bodies of the deliveries that carried
it; the log keeps the rest.

Use `@heyo-sh/create-heyo-crm` to start a project.

MIT.
