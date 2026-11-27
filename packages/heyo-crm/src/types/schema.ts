/**
 * What the adapter is told about the system tables.
 *
 * Heyo CMS carries a full schema snapshot because it *generates* DDL from the
 * configuration. The CRM does not: system tables are hand-written SQL in
 * `migrations/`, and models the admin creates in the panel never produce DDL
 * at all (they live in `models`/`fields`/`records`). What is left for the
 * adapter to know is only the column types, so that a timestamp comes back
 * as a `Date` and a JSON column as an object. `schema/system.ts` is that
 * list, and a test proves it agrees with the SQL.
 */
export type ColumnType = "text" | "integer" | "real" | "boolean" | "timestamp" | "json";

export interface TableCatalog {
  name: string;
  columns: Record<string, ColumnType>;
}

export interface SchemaCatalogSnapshot {
  tables: TableCatalog[];
}
