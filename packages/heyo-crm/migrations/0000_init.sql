-- 0000_init
-- Heyo CRM system schema. Hand-written; applied by `heyo-crm migrate`
-- (local D1, checksum journal) or `wrangler d1 migrations apply --remote`.
-- A file that was applied is never edited: a change is a new file.
--
-- Conventions, which `src/schema/system.ts` mirrors and a test enforces:
--   * timestamps are INTEGER epoch milliseconds,
--   * booleans are INTEGER 0/1,
--   * JSON is TEXT,
--   * unique indexes are named uniq_<table>_<col>[__<col>], other indexes
--     idx_<table>_<col>[__<col>], so a constraint error can be mapped back to
--     the field it is about.
--
-- Models the administrator defines in the panel never produce DDL: they are
-- rows in `models` and `fields`, and their records are rows in `records`.

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------

-- `access` and `scope` apply to salespeople only: `edit` or `read`, their own
-- book or every record. "No access" is a deactivated account.
CREATE TABLE "users" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT,
  "role" TEXT NOT NULL CHECK ("role" IN ('admin', 'sales')),
  "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'invited', 'disabled')),
  "access" TEXT NOT NULL DEFAULT 'edit' CHECK ("access" IN ('edit', 'read')),
  "scope" TEXT NOT NULL DEFAULT 'own' CHECK ("scope" IN ('own', 'all')),
  "password_hash" TEXT,
  "last_login_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_users_email" ON "users" ("email");
CREATE INDEX "idx_users_role__status" ON "users" ("role", "status");

CREATE TABLE "sessions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "token_hash" TEXT NOT NULL,
  "expires_at" INTEGER NOT NULL,
  "ip" TEXT,
  "user_agent" TEXT,
  "last_seen_at" INTEGER,
  "created_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_sessions_token_hash" ON "sessions" ("token_hash");
CREATE INDEX "idx_sessions_user_id" ON "sessions" ("user_id");
CREATE INDEX "idx_sessions_expires_at" ON "sessions" ("expires_at");

-- Invitations and password resets share a table: both are a hashed,
-- single-use, expiring token that names a person. `kind` tells them apart.
CREATE TABLE "invitations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "kind" TEXT NOT NULL DEFAULT 'invite' CHECK ("kind" IN ('invite', 'reset')),
  "email" TEXT NOT NULL,
  "role" TEXT NOT NULL CHECK ("role" IN ('admin', 'sales')),
  "user_id" TEXT REFERENCES "users" ("id") ON DELETE CASCADE,
  "token_hash" TEXT NOT NULL,
  "created_by" TEXT REFERENCES "users" ("id") ON DELETE SET NULL,
  "expires_at" INTEGER NOT NULL,
  "used_at" INTEGER,
  "created_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_invitations_token_hash" ON "invitations" ("token_hash");
CREATE INDEX "idx_invitations_email" ON "invitations" ("email");

CREATE TABLE "api_keys" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "prefix" TEXT NOT NULL,
  "last4" TEXT NOT NULL,
  "key_hash" TEXT NOT NULL,
  "scopes" TEXT NOT NULL,
  "created_by" TEXT REFERENCES "users" ("id") ON DELETE SET NULL,
  "last_used_at" INTEGER,
  "expires_at" INTEGER,
  "revoked_at" INTEGER,
  "created_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_api_keys_key_hash" ON "api_keys" ("key_hash");

-- ---------------------------------------------------------------------------
-- Models and records
-- ---------------------------------------------------------------------------

CREATE TABLE "models" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "slug" TEXT NOT NULL,
  "singular" TEXT NOT NULL,
  "plural" TEXT NOT NULL,
  "icon" TEXT,
  -- The built-in Clients model: pinned first, never archived or removed.
  "system" INTEGER NOT NULL DEFAULT 0,
  -- The name of the field a row is called by, and the table's columns.
  "title_field" TEXT,
  "default_columns" TEXT NOT NULL DEFAULT '[]',
  "position" INTEGER NOT NULL DEFAULT 0,
  -- Bumped by every change to the model or its fields. A form or an import
  -- built against an older revision is refused with a conflict.
  "revision" INTEGER NOT NULL DEFAULT 1,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_models_slug" ON "models" ("slug");

-- A select's choices live in `options` as JSON: they are read, written and
-- validated with the field and never queried on their own.
CREATE TABLE "fields" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "model_id" TEXT NOT NULL REFERENCES "models" ("id") ON DELETE CASCADE,
  -- The key inside the record's JSON document. A label may change, a name
  -- never does, so existing data is never orphaned by a rename.
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "description" TEXT,
  "required" INTEGER NOT NULL DEFAULT 0,
  "unique" INTEGER NOT NULL DEFAULT 0,
  "indexed" INTEGER NOT NULL DEFAULT 0,
  -- A field the product reads by name. Its label and description can
  -- change; its name, type and existence cannot.
  "locked" INTEGER NOT NULL DEFAULT 0,
  "default_value" TEXT,
  "options" TEXT NOT NULL DEFAULT '{}',
  "position" INTEGER NOT NULL DEFAULT 0,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_fields_model_id__name" ON "fields" ("model_id", "name");
CREATE INDEX "idx_fields_model_id__position" ON "fields" ("model_id", "position");

-- Every record of every model. The user-defined values are the JSON in
-- `data`; everything else is a system column the schema editor cannot
-- touch.
--
-- `owner_id` carries no foreign key on purpose: a salesperson who leaves is
-- deactivated, and the id has to survive on the allocation history even
-- after the account is removed. `allocation_batch_id` names the record's
-- latest allocation, so the statements of one allocation `batch()` can find
-- the rows its first statement tagged.
CREATE TABLE "records" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "model_id" TEXT NOT NULL REFERENCES "models" ("id"),
  "data" TEXT NOT NULL DEFAULT '{}',
  "owner_id" TEXT,
  "external_id" TEXT,
  "lifecycle" TEXT,
  "lifecycle_at" INTEGER,
  -- `panel`, `api`, `import`, `saas`: where the record came from.
  "source" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "allocation_batch_id" TEXT,
  "archived_at" INTEGER,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_records_model_id__external_id" ON "records" ("model_id", "external_id");
CREATE INDEX "idx_records_model_id__owner_id__archived_at" ON "records" ("model_id", "owner_id", "archived_at");
-- The allocation order: oldest first, ties broken by id.
CREATE INDEX "idx_records_model_id__created_at__id" ON "records" ("model_id", "created_at", "id");
CREATE INDEX "idx_records_model_id__updated_at" ON "records" ("model_id", "updated_at");
CREATE INDEX "idx_records_model_id__lifecycle" ON "records" ("model_id", "lifecycle");
CREATE INDEX "idx_records_allocation_batch_id" ON "records" ("allocation_batch_id");

-- The typed mirror of a record's unique and indexed scalar values, one row
-- per (record, field). `unique_key` is set only for unique fields, with the
-- value already normalised (an email lowercased), so the unique index below
-- is the one check on uniqueness that cannot race.
CREATE TABLE "record_values" (
  "record_id" TEXT NOT NULL REFERENCES "records" ("id") ON DELETE CASCADE,
  "field_id" TEXT NOT NULL REFERENCES "fields" ("id") ON DELETE CASCADE,
  "value_text" TEXT,
  "value_number" REAL,
  "unique_key" TEXT,
  PRIMARY KEY ("record_id", "field_id")
);
CREATE UNIQUE INDEX "uniq_record_values_field_id__unique_key" ON "record_values" ("field_id", "unique_key");
CREATE INDEX "idx_record_values_field_id__value_text" ON "record_values" ("field_id", "value_text");
CREATE INDEX "idx_record_values_field_id__value_number" ON "record_values" ("field_id", "value_number");

-- A relation field's targets, one row per link. The target carries no
-- cascade: a record that is still somebody's target cannot be deleted.
CREATE TABLE "record_relations" (
  "record_id" TEXT NOT NULL REFERENCES "records" ("id") ON DELETE CASCADE,
  "field_id" TEXT NOT NULL REFERENCES "fields" ("id") ON DELETE CASCADE,
  "target_id" TEXT NOT NULL REFERENCES "records" ("id"),
  "position" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("record_id", "field_id", "target_id")
);
CREATE INDEX "idx_record_relations_target_id" ON "record_relations" ("target_id");

-- What happened to a record, in order. `data` is small and structural — a
-- status before and after, an import id, an event type — and never a note,
-- an email or a name.
CREATE TABLE "timeline" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "record_id" TEXT NOT NULL REFERENCES "records" ("id") ON DELETE CASCADE,
  "type" TEXT NOT NULL,
  "data" TEXT,
  "actor" TEXT,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX "idx_timeline_record_id__created_at__id" ON "timeline" ("record_id", "created_at", "id");

-- ---------------------------------------------------------------------------
-- CSV imports
-- ---------------------------------------------------------------------------

-- The file is a private R2 object (`file_key`), the report another
-- (`report_key`); the retention sweep NULLs both and keeps the counts.
-- `schema_revision` pins the mapping to the model as it was.
CREATE TABLE "imports" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "model_id" TEXT NOT NULL REFERENCES "models" ("id"),
  "file_name" TEXT NOT NULL,
  "file_size" INTEGER NOT NULL,
  "file_key" TEXT,
  "report_key" TEXT,
  "delimiter" TEXT NOT NULL,
  "columns" TEXT NOT NULL DEFAULT '[]',
  "row_count" INTEGER NOT NULL DEFAULT 0,
  "mapping" TEXT NOT NULL DEFAULT '{}',
  "policy" TEXT NOT NULL DEFAULT '{"duplicates":"skip"}',
  "schema_revision" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'queued', 'processing', 'completed', 'completed_with_errors', 'failed')),
  -- The last row number that has a result. The consumer resumes from here.
  "checkpoint" INTEGER NOT NULL DEFAULT 0,
  "created" INTEGER NOT NULL DEFAULT 0,
  "updated" INTEGER NOT NULL DEFAULT 0,
  "skipped" INTEGER NOT NULL DEFAULT 0,
  "invalid" INTEGER NOT NULL DEFAULT 0,
  -- Consecutive failed batches. Five and the import is `failed`.
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "error" TEXT,
  "created_by" TEXT REFERENCES "users" ("id") ON DELETE SET NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL,
  "started_at" INTEGER,
  "finished_at" INTEGER
);
CREATE INDEX "idx_imports_status__created_at" ON "imports" ("status", "created_at");
CREATE INDEX "idx_imports_finished_at" ON "imports" ("finished_at");

-- One row per CSV row, written in the same batch as the record it made, so
-- a redelivered queue message never processes a row twice. `reason` names a
-- field and a rule, never a cell's value.
CREATE TABLE "import_rows" (
  "import_id" TEXT NOT NULL REFERENCES "imports" ("id") ON DELETE CASCADE,
  "row_number" INTEGER NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('created', 'updated', 'skipped', 'invalid')),
  -- NULLed when the record is deleted for good; the row keeps its result.
  "record_id" TEXT,
  "reason" TEXT,
  "created_at" INTEGER NOT NULL,
  PRIMARY KEY ("import_id", "row_number")
);
CREATE INDEX "idx_import_rows_import_id__status" ON "import_rows" ("import_id", "status");
CREATE INDEX "idx_import_rows_record_id" ON "import_rows" ("record_id");

-- The unique keys the rows of one import have claimed so far, hashed, so a
-- later duplicate is reported as one *of row N in this file*. Deleted when
-- the import finishes.
CREATE TABLE "import_keys" (
  "import_id" TEXT NOT NULL REFERENCES "imports" ("id") ON DELETE CASCADE,
  "key" TEXT NOT NULL,
  "row_number" INTEGER NOT NULL,
  PRIMARY KEY ("import_id", "key")
);

-- ---------------------------------------------------------------------------
-- Allocation: exactly N clients or none
-- ---------------------------------------------------------------------------
--
-- D1 has no interactive transaction, only `batch()`, which rolls the whole
-- list back when any statement errors. Two constraints make it exact:
--
--   * `assigned = requested` is a CHECK. The batch tags the candidates in one
--     UPDATE (selected inside that statement, so a competing batch cannot be
--     handed the same rows), then inserts the batch row with `assigned`
--     counted from the tagged rows. Fewer than N → the CHECK fails → nothing
--     is changed.
--   * `idempotency_key` is UNIQUE. A retry with the same key breaks it and
--     the handler answers with the batch the first request made.
--
-- No foreign keys on user or record columns: the history keeps the ids after
-- an account or a client is removed.
CREATE TABLE "allocation_batches" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "model_id" TEXT NOT NULL REFERENCES "models" ("id"),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('assign', 'reassign', 'release')),
  -- NULL for a release: the clients went back to the pool.
  "to_user_id" TEXT,
  -- NULL for an assignment: the clients came from the pool.
  "from_user_id" TEXT,
  "requested" INTEGER NOT NULL,
  "assigned" INTEGER NOT NULL,
  -- The filter it was run from, never the ids (those are the items).
  "scope" TEXT NOT NULL DEFAULT '{}',
  "idempotency_key" TEXT NOT NULL,
  -- The same key with a different request is a conflict, not a replay.
  "request_hash" TEXT NOT NULL,
  "created_by" TEXT,
  "created_at" INTEGER NOT NULL,
  CONSTRAINT "chk_allocation_batches_assigned" CHECK ("assigned" = "requested")
);
CREATE UNIQUE INDEX "uniq_allocation_batches_idempotency_key" ON "allocation_batches" ("idempotency_key");
CREATE INDEX "idx_allocation_batches_model_id__created_at" ON "allocation_batches" ("model_id", "created_at");
CREATE INDEX "idx_allocation_batches_to_user_id__created_at" ON "allocation_batches" ("to_user_id", "created_at");
CREATE INDEX "idx_allocation_batches_from_user_id__created_at" ON "allocation_batches" ("from_user_id", "created_at");

CREATE TABLE "allocation_items" (
  "batch_id" TEXT NOT NULL REFERENCES "allocation_batches" ("id") ON DELETE CASCADE,
  "record_id" TEXT NOT NULL,
  "previous_owner_id" TEXT,
  PRIMARY KEY ("batch_id", "record_id")
);
CREATE INDEX "idx_allocation_items_record_id" ON "allocation_items" ("record_id");

-- ---------------------------------------------------------------------------
-- The SaaS integration
-- ---------------------------------------------------------------------------

-- One row per event the SaaS reports, whatever became of it; `status` tells
-- processed from unmatched from dismissed. `(api_key_id, external_id)` is the
-- idempotency key: the same event sent three times is one row. A matched
-- event is deleted with its client.
CREATE TABLE "events" (
  "id" TEXT NOT NULL PRIMARY KEY,
  -- The key that sent it, or the user id when a session did.
  "api_key_id" TEXT NOT NULL,
  -- The SaaS's id for the event: `signup:42`. Unique per key.
  "external_id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "occurred_at" INTEGER NOT NULL,
  "client_external_id" TEXT,
  "client_email" TEXT,
  "data" TEXT,
  -- The lifecycle the type implies, or NULL for a timeline-only type.
  "lifecycle" TEXT,
  "status" TEXT NOT NULL CHECK ("status" IN ('processed', 'unmatched', 'dismissed')),
  -- Why it is unmatched: `no_match`, `conflict`, `archived`, `disabled`.
  "reason" TEXT,
  -- The client it was applied to. NULL while unmatched or dismissed.
  "record_id" TEXT,
  "created_at" INTEGER NOT NULL,
  "processed_at" INTEGER,
  "processed_by" TEXT
);
CREATE UNIQUE INDEX "uniq_events_api_key_id__external_id" ON "events" ("api_key_id", "external_id");
CREATE INDEX "idx_events_status__created_at" ON "events" ("status", "created_at");
CREATE INDEX "idx_events_record_id__occurred_at" ON "events" ("record_id", "occurred_at");

-- Outgoing webhooks. The secret is encrypted with ENCRYPTION_KEY; the
-- deliveries table is the log the panel shows, with test and replay.
CREATE TABLE "webhooks" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "url" TEXT NOT NULL,
  "events" TEXT NOT NULL,
  "secret_encrypted" TEXT NOT NULL,
  "active" INTEGER NOT NULL DEFAULT 1,
  "created_by" TEXT REFERENCES "users" ("id") ON DELETE SET NULL,
  "created_at" INTEGER NOT NULL,
  "updated_at" INTEGER NOT NULL
);

-- `subject_id` is the client a delivery was about, so deleting the client
-- for good can blank the payload that carried its name and email.
CREATE TABLE "webhook_deliveries" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "webhook_id" TEXT NOT NULL REFERENCES "webhooks" ("id") ON DELETE CASCADE,
  "event_id" TEXT NOT NULL,
  "event_type" TEXT NOT NULL,
  "subject_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'delivered', 'failed')),
  "attempt" INTEGER NOT NULL DEFAULT 0,
  "request_body" TEXT,
  "response_status" INTEGER,
  "response_body" TEXT,
  "error" TEXT,
  "next_attempt_at" INTEGER,
  "delivered_at" INTEGER,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX "idx_webhook_deliveries_webhook_id__created_at" ON "webhook_deliveries" ("webhook_id", "created_at");
CREATE INDEX "idx_webhook_deliveries_status__next_attempt_at" ON "webhook_deliveries" ("status", "next_attempt_at");
CREATE INDEX "idx_webhook_deliveries_subject_id" ON "webhook_deliveries" ("subject_id");

-- ---------------------------------------------------------------------------
-- Outbox, jobs, audit
-- ---------------------------------------------------------------------------

-- The transactional outbox. A row is written in the same batch as the change
-- it describes and delivered afterwards; the worker claims a row before
-- delivering it, so a retried request is harmless.
CREATE TABLE "outbox" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "event_id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "previous" TEXT,
  "actor" TEXT,
  "subject_type" TEXT,
  "subject_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'delivering', 'delivered', 'failed')),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "available_at" INTEGER NOT NULL,
  "processed_at" INTEGER,
  "error" TEXT,
  "created_at" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "uniq_outbox_event_id" ON "outbox" ("event_id");
CREATE INDEX "idx_outbox_status__available_at" ON "outbox" ("status", "available_at");
CREATE INDEX "idx_outbox_subject_type__subject_id__id" ON "outbox" ("subject_type", "subject_id", "id");

-- Recorded job failures. The payload is kept because for some jobs this row
-- is the only remaining copy of what was supposed to happen.
CREATE TABLE "jobs" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "type" TEXT NOT NULL,
  "payload" TEXT,
  "status" TEXT NOT NULL DEFAULT 'failed' CHECK ("status" IN ('failed')),
  "error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX "idx_jobs_status__created_at" ON "jobs" ("status", "created_at");

-- Who did what. Written inside the batch that caused each line, so what is
-- here committed and what is not here did not. Never holds personal data:
-- details name ids, fields and counts.
CREATE TABLE "audit_events" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "action" TEXT NOT NULL,
  "actor_id" TEXT,
  "actor_source" TEXT,
  "subject_type" TEXT,
  "subject_id" TEXT,
  "details" TEXT,
  "ip" TEXT,
  "created_at" INTEGER NOT NULL
);
CREATE INDEX "idx_audit_events_created_at" ON "audit_events" ("created_at");
CREATE INDEX "idx_audit_events_subject_type__subject_id" ON "audit_events" ("subject_type", "subject_id");

-- ---------------------------------------------------------------------------
-- The built-in Clients model
-- ---------------------------------------------------------------------------
--
-- `src/models/clients.ts` carries the same definition and a test proves the
-- two agree. Locked fields are the ones the views, the import, the event
-- matching and allocation read by name; the owner's value is kept in
-- `records.owner_id`.

INSERT INTO "models" ("id", "slug", "singular", "plural", "icon", "system", "title_field", "default_columns", "position", "revision", "created_at", "updated_at")
VALUES ('mdl_clients', 'clients', 'Client', 'Clients', 'users', 1, 'name', '["name","email","company","status","lifecycle","owner_id"]', 0, 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

INSERT INTO "fields" ("id", "model_id", "name", "type", "label", "description", "required", "unique", "indexed", "locked", "default_value", "options", "position", "created_at", "updated_at")
VALUES
  ('fld_clients_name', 'mdl_clients', 'name', 'text', 'Name', NULL, 1, 0, 1, 1, NULL, '{}', 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_email', 'mdl_clients', 'email', 'email', 'Email', 'Optional, unique after trimming and lowercasing.', 0, 1, 1, 1, NULL, '{}', 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_phone', 'mdl_clients', 'phone', 'phone', 'Phone', NULL, 0, 0, 1, 1, NULL, '{}', 2, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_company', 'mdl_clients', 'company', 'text', 'Company', NULL, 0, 0, 1, 0, NULL, '{}', 3, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_status', 'mdl_clients', 'status', 'select', 'Status', 'Where your work with this client stands. Yours to change.', 1, 0, 1, 1, '"new"', '{"options":["new","in-contact","interested","no-contact","declined"]}', 4, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_next_contact_at', 'mdl_clients', 'next_contact_at', 'date', 'Next contact', NULL, 0, 0, 1, 1, NULL, '{}', 5, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_notes', 'mdl_clients', 'notes', 'textarea', 'Notes', NULL, 0, 0, 0, 1, NULL, '{"rows":6}', 6, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('fld_clients_owner', 'mdl_clients', 'owner_id', 'user', 'Owner', 'Who looks after this client. Changing it moves the client, as an allocation does.', 0, 0, 0, 1, NULL, '{"owner":true}', 7, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
