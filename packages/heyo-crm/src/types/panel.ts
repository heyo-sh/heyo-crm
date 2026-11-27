import type { Role } from "./actor";
import type { ApiKeyScope } from "./auth";
import type { JsonValue } from "./json";
import type { FieldTypeDescription } from "./models";

/**
 * The panel, as files the handler can serve.
 *
 * An interface rather than a directory, because the bundle has to be
 * readable from a Worker, where there is no filesystem.
 * `@heyo-sh/heyo-crm-admin` implements it; the engine only serves it.
 */
export interface AdminAsset {
  body: string | Uint8Array;
  contentType: string;
  etag?: string;
  cacheControl?: string;
}

/** Where the panel is mounted, handed to the bundle once per process. */
export interface AdminMountContext {
  basePath: string;
  panelPath: string;
  title: string;
}

export interface AdminAssets {
  /** `heyo-crm-admin@<hash>`, printed by `crm.inspect().admin.panel`. */
  id: string;
  configure?(context: AdminMountContext): void;
  /** `""` is the HTML shell; anything else is a file under the panel root. */
  asset(path: string): Promise<AdminAsset | null>;
}

/**
 * What the panel is told about this deployment: `GET /panel`.
 *
 * The panel is one static bundle serving every installation, so everything
 * it renders has to arrive as data. Two rules decide what may appear here:
 * only what survives JSON, and resolved rather than raw. The per-actor parts
 * are advisory — the engine decides every read and write.
 */
export interface PanelNavItem {
  key: string;
  label: string;
  /** A panel path: `/clients`, `/settings/team`. */
  path: string;
  /** A Tabler icon name the panel maps to a component; unknown falls back. */
  icon: string;
  /**
   * The places inside this one. The sidebar draws the entry alone — the
   * screen has its own tabs for these — and the ⌘K palette lists them so
   * "webhooks" is two keystrokes away.
   */
  children?: PanelNavItem[];
}

export interface PanelConfig {
  title: string;
  basePath: string;
  panelPath: string;
  auth: {
    /** The sign-in screen offers to create the first account. */
    setupRequired: boolean;
    apiKeys: boolean;
    /** What a key may be issued with; the API key dialog lists these. */
    apiKeyScopes: ApiKeyScope[];
  };
  webhooks: {
    /** What a receiver may subscribe to; the subscription dialog lists these. */
    events: string[];
    /**
     * Whether `ENCRYPTION_KEY` resolves. Without it a subscription cannot
     * be stored, and the screen says so instead of offering a dialog that
     * fails.
     */
    enabled: boolean;
  };
  /** How the SaaS side is configured, so the screens can say it. */
  integration: {
    createClientsFromEvents: boolean;
    /** The client fields `PUT /v1/clients/:id` may write. */
    apiFields: string[];
  };
  /**
   * The import limits, so the wizard says them before the upload rather
   * than after it. `enabled` is false when no file store and queue are
   * configured, and a model's table offers no Import button rather than
   * one to a function that cannot run.
   */
  imports: {
    enabled: boolean;
    maxFileSize: string;
    maxRows: number;
    retention: string;
  };
  /** The most one allocation batch moves, so the dialog says the limit the engine applies. */
  allocations: { limit: number };
  /** What the caller's role may see. Empty for an anonymous caller. */
  navigation: PanelNavItem[];
  /** The caller's role, or `null`. The sidebar is drawn from it. */
  role: Role | null;
  /**
   * The active models, in sidebar order, with the built-in Clients first.
   * The sidebar's **Data** tree is drawn from these.
   *
   * Empty for an anonymous caller. Read from the `models` and `fields`
   * tables on every call, so a model created a second ago is in the next
   * answer without a deploy. Archived models are not here; the schema
   * editor lists them through `GET /models`.
   */
  models: PanelModel[];
  /** The field types a model may carry, with what each allows. */
  fieldTypes: FieldTypeDescription[];
}

/**
 * The field types a model may carry. The vocabulary is
 * fixed here, not in the panel: `field-input.tsx` maps each name to a
 * heyo-ui control, and a name it does not know is drawn as text.
 */
export type PanelFieldType =
  | "text"
  | "textarea"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  | "email"
  | "phone"
  | "url"
  | "select"
  | "multiselect"
  | "relation"
  | "user";

export interface PanelField {
  /** `fld_…`, or `sys_…` for a column drawn as a field. */
  id: string;
  name: string;
  type: PanelFieldType;
  label: string;
  description?: string;
  required: boolean;
  unique: boolean;
  /**
   * Written by the engine, never by a form: `lifecycle`, `external_id`.
   * Drawn disabled with a badge rather than hidden, so the value is seen.
   * Also true of a model's owner field for a caller who may not move
   * records between people — the value is theirs to read, not to change.
   */
  readOnly: boolean;
  /** A column on every record rather than a row in `fields`; not editable in the schema. */
  system: boolean;
  /** Mirrored into `record_values`, so a filter or a sort on it has an index. */
  indexed: boolean;
  /** Name, type and existence are fixed; label, description and options are not. */
  locked: boolean;
  position: number;
  defaultValue?: JsonValue;
  /**
   * The type's own options: `select` carries `options`, `relation` its
   * `target`, `number` its bounds, a team member field `owner: true` when
   * it is the one that says whose the record is. The panel reads them by
   * field type.
   */
  options: Record<string, JsonValue>;
}

export interface PanelModel {
  id: string;
  slug: string;
  singular: string;
  plural: string;
  icon: string | null;
  /** The built-in Clients model: pinned first, never archived. */
  system: boolean;
  /** The field a row is named by. Resolved here so the panel never guesses. */
  titleField: string | null;
  defaultColumns: string[];
  /**
   * The columns the table lets you change in place — a status picked from
   * the row, a note written from it — without opening the record. Field
   * names; a column is editable for this caller only where the field is
   * not read-only to them and `can.update` holds, and the engine decides
   * the write again with the row in hand.
   */
  editableColumns: string[];
  /**
   * The schema revision the fields below belong to. A write carries it
   * back as `schemaRevision`; the engine refuses one from an older revision.
   */
  revision: number;
  /** Active fields in position order; the built-in model's system fields last. */
  fields: PanelField[];
  /**
   * What this actor may do, evaluated without a record.
   *
   * Drives whether the panel offers a button, not whether the write
   * succeeds: the engine answers that again with the row in hand, which is
   * where "only your own clients" is decided.
   */
  can: { read: boolean; create: boolean; update: boolean; archive: boolean };
}
