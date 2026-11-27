import type { JsonObject, JsonValue } from "../types/json";
import type { PanelField, PanelFieldType } from "../types/panel";

/**
 * The built-in model: Clients.
 *
 * `name`, `email`, `phone`, `company`, `status`, `next contact`, `notes` and
 * the owner as a team member field, plus the system columns every record
 * has: `lifecycle`, `external_id`, the dates.
 *
 * The definition lives in the `models`/`fields` tables, seeded by
 * `migrations/0000_init.sql`; this is the same list in TypeScript. A test
 * checks that the seeded rows hydrate to exactly this. The record engine
 * reads the two *system* fields from it, because `lifecycle` and
 * `external_id` are columns, not rows, and the panel still has to draw
 * them. The views, the import and the event matching depend on these
 * names, which is why those rows are `locked`.
 */

export const clientsModelId = "mdl_clients";
export const clientsSlug = "clients";

/** The salesperson's own state of a client. Editable; the engine never sets it. */
export const clientStatuses = [
  "new",
  "in-contact",
  "interested",
  "no-contact",
  "declined",
] as const;

/** The SaaS's state of a client. Read-only in the panel; events move it. */
export const lifecycles = ["lead", "registered", "active", "paying", "churned"] as const;

export interface SeedField {
  id: string;
  name: string;
  type: PanelFieldType;
  label: string;
  description: string | null;
  required: boolean;
  unique: boolean;
  indexed: boolean;
  locked: boolean;
  defaultValue: JsonValue | undefined;
  options: JsonObject;
}

/** The rows `0000_init.sql` inserts, in position order. */
export const clientsSeedFields: SeedField[] = [
  {
    id: "fld_clients_name",
    name: "name",
    type: "text",
    label: "Name",
    description: null,
    required: true,
    unique: false,
    indexed: true,
    locked: true,
    defaultValue: undefined,
    options: {},
  },
  {
    id: "fld_clients_email",
    name: "email",
    type: "email",
    label: "Email",
    description: "Optional, unique after trimming and lowercasing.",
    required: false,
    unique: true,
    indexed: true,
    locked: true,
    defaultValue: undefined,
    options: {},
  },
  {
    id: "fld_clients_phone",
    name: "phone",
    type: "phone",
    label: "Phone",
    description: null,
    required: false,
    unique: false,
    indexed: true,
    locked: true,
    defaultValue: undefined,
    options: {},
  },
  {
    id: "fld_clients_company",
    name: "company",
    type: "text",
    label: "Company",
    description: null,
    required: false,
    unique: false,
    indexed: true,
    locked: false,
    defaultValue: undefined,
    options: {},
  },
  {
    id: "fld_clients_status",
    name: "status",
    type: "select",
    label: "Status",
    description: "Where your work with this client stands. Yours to change.",
    required: true,
    unique: false,
    indexed: true,
    locked: true,
    defaultValue: "new",
    options: { options: [...clientStatuses] },
  },
  {
    id: "fld_clients_next_contact_at",
    name: "next_contact_at",
    type: "date",
    label: "Next contact",
    description: null,
    required: false,
    unique: false,
    indexed: true,
    locked: true,
    defaultValue: undefined,
    options: {},
  },
  {
    id: "fld_clients_notes",
    name: "notes",
    type: "textarea",
    label: "Notes",
    description: null,
    required: false,
    unique: false,
    indexed: false,
    locked: true,
    defaultValue: undefined,
    options: { rows: 6 },
  },
  {
    // The owner, as a field: its value is the record's `owner_id` column
    // (see `isOwnerField`), which is why it is never indexed in
    // `record_values` and never a column of an import.
    id: "fld_clients_owner",
    name: "owner_id",
    type: "user",
    label: "Owner",
    description:
      "Who looks after this client. Changing it moves the client, as an allocation does.",
    required: false,
    unique: false,
    indexed: false,
    locked: true,
    defaultValue: undefined,
    options: { owner: true },
  },
];

/**
 * The two fields every client has that are not rows in `fields`.
 *
 * Columns on `records`, written by the SaaS through the API and by events,
 * never by a form: drawn disabled with a badge so the value is seen.
 */
export function clientSystemFields(): PanelField[] {
  return [
    {
      id: "sys_lifecycle",
      name: "lifecycle",
      type: "select",
      label: "Lifecycle",
      description: "What the client did in the SaaS. Moved by events, never by hand.",
      required: false,
      unique: false,
      readOnly: true,
      system: true,
      indexed: true,
      locked: true,
      position: 1000,
      defaultValue: "lead",
      options: { options: [...lifecycles] },
    },
    {
      id: "sys_external_id",
      name: "external_id",
      type: "text",
      label: "External ID",
      description: "The client's id in the SaaS. Set by the API or an import.",
      required: false,
      unique: true,
      readOnly: true,
      system: true,
      indexed: true,
      locked: true,
      position: 1001,
      options: {},
    },
  ];
}
