import type { ActivityEntry, PanelConfig } from "@heyo-sh/heyo-crm/types";
import {
  IconArchive,
  IconArrowsExchange,
  IconBolt,
  IconFileImport,
  IconKey,
  IconLogin,
  IconPencil,
  IconPlus,
  IconRotateClockwise,
  IconSchema,
  IconShieldX,
  IconTrash,
  IconUserCheck,
  IconUserMinus,
  IconUserPlus,
  IconWebhook,
  type Icon,
} from "@tabler/icons-react";

import { importPath } from "./models";

/**
 * One line of the audit trail, in words.
 *
 * The engine stores what happened structurally — `allocation.assign`, the
 * ids, the counts — and never a sentence; the sentence is made here, once,
 * for the dashboard feed and the Settings → Activity tab. A person is named
 * from the team the screen loaded and a model by its label, so the line
 * reads "Allocated 25 clients to Anna", never "allocation.assign usr_…".
 */
export interface ActivityLine {
  title: string;
  /** A second, quieter part: the counts, the reason, the field. */
  detail: string | null;
  icon: Icon;
  tone: "neutral" | "info" | "success" | "warning" | "danger";
  /** Where the line leads, when it is about something that can be opened. */
  to: string | null;
}

export interface ActivityContext {
  config: PanelConfig;
  /** A user id as a name, or null when the team does not have them. */
  person: (id: unknown) => string | null;
}

export function describeActivity(entry: ActivityEntry, context: ActivityContext): ActivityLine {
  const details = entry.details ?? {};
  const text = (key: string) =>
    typeof details[key] === "string" ? (details[key] as string) : null;
  const count = (key: string) =>
    typeof details[key] === "number" ? (details[key] as number) : null;
  const model = (slug: string | null) =>
    context.config.models.find((candidate) => candidate.slug === slug);
  const plural = (slug: string | null, n: number | null) => {
    const found = model(slug);
    if (!found) return n === 1 ? "record" : "records";
    return (n === 1 ? found.singular : found.plural).toLowerCase();
  };
  const line = (
    title: string,
    icon: Icon,
    tone: ActivityLine["tone"] = "neutral",
    extra: Partial<ActivityLine> = {},
  ): ActivityLine => ({ title, detail: null, icon, tone, to: null, ...extra });
  const who = (key: string) => context.person(details[key]) ?? "a colleague";
  // An import opens where it lives, under its model's table.
  const anImport = () => {
    const into = model(text("model"));
    return { to: into ? importPath(into, entry.subjectId ?? undefined) : null };
  };

  switch (entry.action) {
    case "allocation.assign": {
      const n = count("assigned") ?? count("requested");
      return line(
        `Allocated ${n ?? ""} ${plural(text("model"), n)} to ${who("to")}`.replace("  ", " "),
        IconUserCheck,
        "info",
        { to: `/allocations/${entry.subjectId}` },
      );
    }
    case "allocation.reassign": {
      const n = count("assigned") ?? count("requested");
      return line(
        `Reassigned ${n ?? ""} ${plural(text("model"), n)} from ${who("from")} to ${who("to")}`.replace(
          "  ",
          " ",
        ),
        IconArrowsExchange,
        "info",
        { to: `/allocations/${entry.subjectId}` },
      );
    }
    case "allocation.release": {
      const n = count("assigned") ?? count("requested");
      return line(
        `Released ${n ?? ""} ${plural(text("model"), n)} from ${who("from")} to the pool`.replace(
          "  ",
          " ",
        ),
        IconUserMinus,
        "warning",
        { to: `/allocations/${entry.subjectId}` },
      );
    }

    case "import.uploaded":
      return line(`Uploaded a CSV of ${count("rows") ?? "?"} rows`, IconFileImport, "neutral", {
        detail: model(text("model"))?.plural ?? null,
        ...anImport(),
      });
    case "import.started":
      return line(`Started an import of ${count("rows") ?? "?"} rows`, IconFileImport, "info", {
        detail: model(text("model"))?.plural ?? null,
        ...anImport(),
      });
    case "import.finished":
      return line(
        "Import finished",
        IconFileImport,
        (count("invalid") ?? 0) > 0 ? "warning" : "success",
        {
          detail: [
            `${count("created") ?? 0} created`,
            `${count("updated") ?? 0} updated`,
            `${count("skipped") ?? 0} skipped`,
            `${count("invalid") ?? 0} invalid`,
          ].join(" · "),
          ...anImport(),
        },
      );
    case "import.failed":
      return line("Import failed", IconFileImport, "danger", {
        detail: text("reason"),
        ...anImport(),
      });
    case "import.resumed":
      return line("Resumed an import", IconFileImport, "info", anImport());
    case "import.deleted":
      return line("Deleted an import", IconTrash, "neutral");

    case "records.bulk.archive":
      return line(
        `Archived ${count("count") ?? "?"} ${plural(text("model"), count("count"))}`,
        IconArchive,
        "warning",
      );
    case "records.bulk.restore":
      return line(
        `Restored ${count("count") ?? "?"} ${plural(text("model"), count("count"))}`,
        IconRotateClockwise,
        "success",
      );

    case "model.created":
    case "model.updated":
    case "model.archived":
    case "model.restored":
    case "model.removed":
    case "field.created":
    case "field.updated":
    case "field.archived":
    case "field.restored":
    case "field.removed":
    case "fields.reordered": {
      const id = subjectModel(entry);
      const subject = context.config.models.find((candidate) => candidate.id === id);
      const name = subject?.plural ?? text("slug");
      const verb = schemaVerbs[entry.action] ?? entry.action;
      // The field by its label where the model still has it; the stored
      // key otherwise (a removed field has no label left to show).
      const field = text("name")
        ? (subject?.fields.find((candidate) => candidate.name === text("name"))?.label ??
          text("name"))
        : null;
      return line(verb, IconSchema, entry.action.endsWith("removed") ? "warning" : "neutral", {
        detail: [name, field].filter(Boolean).join(" · ") || null,
        to: entry.action === "model.removed" ? null : `/settings/models/${entry.subjectId}`,
      });
    }

    case "user.invited":
      return line(
        `Invited ${context.person(entry.subjectId) ?? "somebody"}`,
        IconUserPlus,
        "info",
        { detail: text("role") },
      );
    case "user.joined":
      return line(
        details.first === true ? "Created the first account" : "Joined the team",
        IconUserPlus,
        "success",
      );
    case "user.updated": {
      const previous = (details.previous ?? {}) as {
        role?: string;
        status?: string;
        access?: string;
        scope?: string;
      };
      const parts = [
        text("role") && text("role") !== previous.role
          ? `role ${previous.role ?? "?"} → ${text("role")}`
          : null,
        text("status") && text("status") !== previous.status
          ? `status ${previous.status ?? "?"} → ${text("status")}`
          : null,
        text("access") && previous.access && text("access") !== previous.access
          ? `access ${previous.access} → ${text("access")}`
          : null,
        text("scope") && previous.scope && text("scope") !== previous.scope
          ? `records ${previous.scope} → ${text("scope")}`
          : null,
      ].filter((part): part is string => part !== null);
      return line(
        `Changed ${context.person(entry.subjectId) ?? "an account"}`,
        IconPencil,
        "neutral",
        { detail: parts.join(" · ") || null },
      );
    }
    case "user.removed":
      return line("Removed an account", IconTrash, "warning", { detail: text("role") });
    case "user.password.changed":
      return line("Changed their password", IconKey, "neutral");
    case "user.password.reset_requested":
      return line(
        `Made a reset link for ${context.person(entry.subjectId) ?? "an account"}`,
        IconKey,
        "neutral",
      );
    case "user.password.reset":
      return line("Reset a password with a link", IconKey, "neutral");

    case "auth.sign_in":
      return line("Signed in", IconLogin, "neutral");
    case "auth.sign_in.failed":
      return line("A sign-in failed", IconShieldX, "danger");

    case "apikey.created":
      return line("Issued an API key", IconKey, "info", { detail: text("name") });
    case "apikey.rotated":
      return line("Rotated an API key", IconKey, "neutral", { detail: text("name") });
    case "apikey.revoked":
      return line("Revoked an API key", IconKey, "warning", { detail: text("name") });

    case "webhook.created":
      return line("Subscribed a webhook receiver", IconWebhook, "info", { detail: text("url") });
    case "webhook.updated":
      return line("Changed a webhook subscription", IconWebhook, "neutral", {
        detail: text("url"),
      });
    case "webhook.removed":
      return line("Removed a webhook subscription", IconWebhook, "warning", {
        detail: text("url"),
      });
    case "webhook.tested":
      return line("Sent a test webhook", IconWebhook, "neutral", { detail: text("url") });
    case "webhook.replayed":
      return line("Replayed a webhook delivery", IconWebhook, "neutral");

    default:
      // A line this panel does not know yet still says what it is.
      return line(
        entry.action.replaceAll(".", " ").replaceAll("_", " "),
        entry.action.startsWith("event") ? IconBolt : IconPlus,
      );
  }
}

/** The schema lines name the model by the id they are about. */
function subjectModel(entry: ActivityEntry): string | null {
  return entry.subjectType === "model" ? entry.subjectId : null;
}

const schemaVerbs: Record<string, string> = {
  "model.created": "Created a model",
  "model.updated": "Changed a model",
  "model.archived": "Archived a model",
  "model.restored": "Restored a model",
  "model.removed": "Removed a model",
  "field.created": "Added a field",
  "field.updated": "Changed a field",
  "field.archived": "Archived a field",
  "field.restored": "Restored a field",
  "field.removed": "Removed a field",
  "fields.reordered": "Reordered fields",
};

/** Who, for the line's time column: a name, the SaaS, or the CRM itself. */
export function activityActor(entry: ActivityEntry): string {
  if (!entry.actor) return entry.action.startsWith("auth.") ? "unknown" : "the CRM";
  if (entry.actor.source === "api-key")
    return entry.actor.name ? `key "${entry.actor.name}"` : "an API key";
  return entry.actor.name ?? entry.actor.email ?? "a removed account";
}
