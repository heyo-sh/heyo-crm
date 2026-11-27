import type { ColumnType, SchemaCatalogSnapshot, TableCatalog } from "../types/schema";

/**
 * The journals.
 *
 * `crm_migrations` is written by `heyo-crm migrate`; `d1_migrations` is what
 * `wrangler d1 migrations apply` writes. The adapter reads both, so a file
 * applied by either tool is applied for the other.
 */
export const migrationsTable = "crm_migrations";
export const wranglerMigrationsTable = "d1_migrations";

/**
 * Column types of every system table, mirroring `migrations/*.sql`.
 *
 * Not a schema generator: the SQL is the source of truth and is written by
 * hand. This is what the adapter needs to decode a row — which INTEGER is a
 * moment, which TEXT is JSON — and `test/schema.test.ts` applies the SQL to
 * an in-memory SQLite and checks that every table and column here exists
 * there with a compatible storage class, so the two cannot drift silently.
 */
export function systemTables(): TableCatalog[] {
  return [
    table("users", {
      id: "text",
      email: "text",
      name: "text",
      role: "text",
      status: "text",
      access: "text",
      scope: "text",
      password_hash: "text",
      last_login_at: "timestamp",
      created_at: "timestamp",
      updated_at: "timestamp",
    }),
    table("sessions", {
      id: "text",
      user_id: "text",
      token_hash: "text",
      expires_at: "timestamp",
      ip: "text",
      user_agent: "text",
      last_seen_at: "timestamp",
      created_at: "timestamp",
    }),
    table("invitations", {
      id: "text",
      kind: "text",
      email: "text",
      role: "text",
      user_id: "text",
      token_hash: "text",
      created_by: "text",
      expires_at: "timestamp",
      used_at: "timestamp",
      created_at: "timestamp",
    }),
    table("api_keys", {
      id: "text",
      name: "text",
      prefix: "text",
      last4: "text",
      key_hash: "text",
      scopes: "json",
      created_by: "text",
      last_used_at: "timestamp",
      expires_at: "timestamp",
      revoked_at: "timestamp",
      created_at: "timestamp",
    }),
    table("outbox", {
      id: "text",
      event_id: "text",
      type: "text",
      payload: "json",
      previous: "json",
      actor: "json",
      subject_type: "text",
      subject_id: "text",
      status: "text",
      attempts: "integer",
      available_at: "timestamp",
      processed_at: "timestamp",
      error: "text",
      created_at: "timestamp",
    }),
    table("jobs", {
      id: "text",
      type: "text",
      payload: "json",
      status: "text",
      error: "text",
      attempts: "integer",
      created_at: "timestamp",
    }),
    table("audit_events", {
      id: "text",
      action: "text",
      actor_id: "text",
      actor_source: "text",
      subject_type: "text",
      subject_id: "text",
      details: "json",
      ip: "text",
      created_at: "timestamp",
    }),
    table("webhooks", {
      id: "text",
      url: "text",
      events: "json",
      secret_encrypted: "text",
      active: "boolean",
      created_by: "text",
      created_at: "timestamp",
      updated_at: "timestamp",
    }),
    table("webhook_deliveries", {
      id: "text",
      webhook_id: "text",
      event_id: "text",
      event_type: "text",
      status: "text",
      attempt: "integer",
      request_body: "json",
      response_status: "integer",
      response_body: "text",
      error: "text",
      next_attempt_at: "timestamp",
      delivered_at: "timestamp",
      created_at: "timestamp",
      subject_id: "text",
    }),
    table("models", {
      id: "text",
      slug: "text",
      singular: "text",
      plural: "text",
      icon: "text",
      system: "boolean",
      title_field: "text",
      default_columns: "json",
      editable_columns: "json",
      position: "integer",
      revision: "integer",
      archived_at: "timestamp",
      created_at: "timestamp",
      updated_at: "timestamp",
    }),
    table("fields", {
      id: "text",
      model_id: "text",
      name: "text",
      type: "text",
      label: "text",
      description: "text",
      required: "boolean",
      unique: "boolean",
      indexed: "boolean",
      locked: "boolean",
      default_value: "json",
      options: "json",
      position: "integer",
      archived_at: "timestamp",
      created_at: "timestamp",
      updated_at: "timestamp",
    }),
    table("records", {
      id: "text",
      model_id: "text",
      data: "json",
      owner_id: "text",
      external_id: "text",
      lifecycle: "text",
      lifecycle_at: "timestamp",
      source: "text",
      version: "integer",
      archived_at: "timestamp",
      created_at: "timestamp",
      updated_at: "timestamp",
      allocation_batch_id: "text",
    }),
    table("record_values", {
      record_id: "text",
      field_id: "text",
      value_text: "text",
      value_number: "real",
      unique_key: "text",
    }),
    table("record_relations", {
      record_id: "text",
      field_id: "text",
      target_id: "text",
      position: "integer",
    }),
    table("imports", {
      id: "text",
      model_id: "text",
      file_name: "text",
      file_size: "integer",
      file_key: "text",
      report_key: "text",
      delimiter: "text",
      columns: "json",
      row_count: "integer",
      mapping: "json",
      policy: "json",
      schema_revision: "integer",
      status: "text",
      checkpoint: "integer",
      created: "integer",
      updated: "integer",
      skipped: "integer",
      invalid: "integer",
      attempts: "integer",
      error: "text",
      created_by: "text",
      created_at: "timestamp",
      updated_at: "timestamp",
      started_at: "timestamp",
      finished_at: "timestamp",
    }),
    table("import_rows", {
      import_id: "text",
      row_number: "integer",
      status: "text",
      record_id: "text",
      reason: "text",
      created_at: "timestamp",
    }),
    table("import_keys", {
      import_id: "text",
      key: "text",
      row_number: "integer",
    }),
    table("timeline", {
      id: "text",
      record_id: "text",
      type: "text",
      data: "json",
      actor: "json",
      created_at: "timestamp",
    }),
    table("allocation_batches", {
      id: "text",
      model_id: "text",
      kind: "text",
      to_user_id: "text",
      from_user_id: "text",
      requested: "integer",
      assigned: "integer",
      scope: "json",
      idempotency_key: "text",
      request_hash: "text",
      created_by: "text",
      created_at: "timestamp",
    }),
    table("allocation_items", {
      batch_id: "text",
      record_id: "text",
      previous_owner_id: "text",
    }),
    table("events", {
      id: "text",
      api_key_id: "text",
      external_id: "text",
      type: "text",
      occurred_at: "timestamp",
      client_external_id: "text",
      client_email: "text",
      data: "json",
      lifecycle: "text",
      status: "text",
      reason: "text",
      record_id: "text",
      created_at: "timestamp",
      processed_at: "timestamp",
      processed_by: "text",
    }),
  ];
}

export function systemSchema(): SchemaCatalogSnapshot {
  return { tables: systemTables() };
}

/** Names the engine reserves; a model slug may not take one of them. */
export function systemTableNames(): string[] {
  return [
    migrationsTable,
    wranglerMigrationsTable,
    ...systemTables().map((entry) => entry.name),
  ].sort();
}

/** The SQLite storage class each catalog type is declared as in the SQL. */
export const sqliteStorageClass: Record<ColumnType, string> = {
  text: "TEXT",
  integer: "INTEGER",
  real: "REAL",
  boolean: "INTEGER",
  timestamp: "INTEGER",
  json: "TEXT",
};

function table(name: string, columns: Record<string, ColumnType>): TableCatalog {
  return { name, columns };
}
