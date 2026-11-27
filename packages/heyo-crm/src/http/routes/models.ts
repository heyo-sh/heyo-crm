import { CrmError } from "../../errors";
import { registeredFieldTypes } from "../../fields";
import type { CrmInstance } from "../../types/instance";
import type { JsonObject, JsonValue } from "../../types/json";
import type { FieldInput, FieldPatch, ModelInput, ModelPatch } from "../../types/models";
import type { PanelFieldType } from "../../types/panel";
import type { RouteRecord } from "../../types/routes";
import { requirePermission, requireSession } from "../guard";
import { boolean } from "../params";
import {
  json,
  noContent,
  optionalString,
  optionalStringArray,
  readJsonObject,
  requireString,
} from "../respond";
import { jsonBody, okJson, pathParam, queryParam, ref } from "../spec";

/**
 * The schema editor's API: models and fields as rows.
 *
 * Administrative and session-only, like the team routes: a model is the
 * shape of the product, an API key has no business reshaping it, and
 * `models:*` is held by no role but `admin`. Every write answers with the
 * whole model afterwards — fields, revision and all — because the panel's
 * editor redraws from exactly that.
 *
 * No counterpart in Heyo CMS, where collections are code and the only
 * schema route is `GET /panel`. What is kept from the CMS is the shape of
 * refusal: a change the data cannot take is a `409` with `details` saying
 * what is in the way, never a change that was half-made.
 */
export function modelRoutes(crm: CrmInstance): RouteRecord[] {
  const tags = ["models"];
  const admin = (context: { actor: Parameters<typeof requireSession>[0] }) =>
    requireSession(requirePermission(context.actor, "models:manage"));

  return [
    {
      method: "GET",
      path: "/models",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "models:read");
        const includeArchived = boolean(context.query.get("archived"), "archived") ?? false;
        const models = await crm.models.list({ includeArchived });
        return json({ models });
      },
      openapi: {
        summary: "The models",
        description:
          "Every model with every field, archived fields included, in sidebar order. `?archived=true` includes archived models.",
        tags,
        parameters: [queryParam("archived", "boolean", "Include archived models.")],
        responses: {
          "200": okJson(
            { type: "object", properties: { models: { type: "array", items: ref("Model") } } },
            "The models.",
          ),
          "403": okJson(ref("Error"), "Needs `models:read`."),
        },
      },
    },
    {
      method: "POST",
      path: "/models",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const body = await readJsonObject(context.request);
        const input: ModelInput = {
          singular: requireString(body, "singular"),
          plural: requireString(body, "plural"),
          ...(optionalString(body, "slug") === undefined
            ? {}
            : { slug: optionalString(body, "slug") as string }),
          ...(body.icon === undefined ? {} : { icon: body.icon as string | null }),
        };
        const model = await crm.models.create(input, actor);
        return json({ model }, 201);
      },
      openapi: {
        summary: "Create a model",
        description:
          "A model is rows in `models`, never a table: it is usable the moment this answers, without a deploy. Add fields next.",
        tags,
        requestBody: jsonBody({
          type: "object",
          required: ["singular", "plural"],
          properties: {
            singular: { type: "string" },
            plural: { type: "string" },
            slug: { type: "string", description: "Defaults to the plural, slugified." },
            icon: {
              type: ["string", "null"],
              description: "A Tabler icon name the panel knows; unknown falls back.",
            },
          },
        }),
        responses: {
          "201": okJson({ type: "object", properties: { model: ref("Model") } }, "The model."),
          "403": okJson(ref("Error"), "Needs `models:manage` and a session."),
          "409": okJson(ref("Error"), "The slug is taken."),
          "422": okJson(ref("Error"), "A label or the slug is not acceptable."),
        },
      },
    },
    {
      method: "GET",
      path: "/models/:id",
      source: "core",
      handler: async (context) => {
        requirePermission(context.actor, "models:read");
        const model = await crm.models.get(context.params.id ?? "");
        if (!model) throw CrmError.notFound("No such model.");
        return json({ model });
      },
      openapi: {
        summary: "One model",
        tags,
        parameters: [pathParam("id", "Model id or slug.")],
        responses: {
          "200": okJson({ type: "object", properties: { model: ref("Model") } }, "The model."),
          "404": okJson(ref("Error"), "No such model."),
        },
      },
    },
    {
      method: "PATCH",
      path: "/models/:id",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const body = await readJsonObject(context.request);
        const patch: ModelPatch = {};
        const singular = optionalString(body, "singular");
        if (singular !== undefined) patch.singular = singular;
        const plural = optionalString(body, "plural");
        if (plural !== undefined) patch.plural = plural;
        const slug = optionalString(body, "slug");
        if (slug !== undefined) patch.slug = slug;
        if (body.icon !== undefined) patch.icon = body.icon as string | null;
        if (body.titleField !== undefined) patch.titleField = body.titleField as string | null;
        const columns = optionalStringArray(body, "defaultColumns");
        if (columns !== undefined) patch.defaultColumns = columns;
        const editable = optionalStringArray(body, "editableColumns");
        if (editable !== undefined) patch.editableColumns = editable;
        const model = await crm.models.update(context.params.id ?? "", patch, actor);
        return json({ model });
      },
      openapi: {
        summary: "Rename a model, change its icon, title field, columns or editable columns",
        description:
          "Metadata only; records are untouched and the revision is bumped. The built-in model keeps its slug.",
        tags,
        parameters: [pathParam("id", "Model id.")],
        requestBody: jsonBody({
          type: "object",
          properties: {
            singular: { type: "string" },
            plural: { type: "string" },
            slug: { type: "string" },
            icon: { type: ["string", "null"] },
            titleField: {
              type: ["string", "null"],
              description: "An active field whose value names a record.",
            },
            defaultColumns: { type: "array", items: { type: "string" } },
            editableColumns: {
              type: "array",
              items: { type: "string" },
              description:
                "Fields the table lets you change in place, without opening the record. The write is still the record's own `PATCH`.",
            },
          },
        }),
        responses: modelWriteResponses(),
      },
    },
    {
      method: "DELETE",
      path: "/models/:id",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        await crm.models.remove(context.params.id ?? "", actor);
        return noContent();
      },
      openapi: {
        summary: "Remove an archived, empty model",
        description:
          "Only an archived model with no records and no relation pointing at it. Records are never removed by removing their model.",
        tags,
        parameters: [pathParam("id", "Model id.")],
        responses: {
          "204": { description: "Removed." },
          "403": okJson(ref("Error"), "Needs `models:manage` and a session."),
          "404": okJson(ref("Error"), "No such model."),
          "409": okJson(
            ref("Error"),
            "Not archived, still holds records, or still a relation target.",
          ),
        },
      },
    },
    {
      method: "POST",
      path: "/models/:id/archive",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        return json({ model: await crm.models.archive(context.params.id ?? "", actor) });
      },
      openapi: {
        summary: "Archive a model",
        description:
          "It leaves the sidebar and refuses writes; its records stay exactly as they are. Reversible.",
        tags,
        parameters: [pathParam("id", "Model id.")],
        responses: modelWriteResponses(),
      },
    },
    {
      method: "POST",
      path: "/models/:id/restore",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        return json({ model: await crm.models.restore(context.params.id ?? "", actor) });
      },
      openapi: {
        summary: "Restore an archived model",
        tags,
        parameters: [pathParam("id", "Model id.")],
        responses: modelWriteResponses(),
      },
    },

    // -----------------------------------------------------------------------
    // Fields
    // -----------------------------------------------------------------------

    {
      method: "POST",
      path: "/models/:id/fields",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const body = await readJsonObject(context.request);
        const name = optionalString(body, "name");
        const input: FieldInput = {
          ...(name === undefined ? {} : { name }),
          type: requireString(body, "type") as PanelFieldType,
          ...fieldPatch(body),
        };
        const model = await crm.models.addField(context.params.id ?? "", input, actor);
        return json({ model }, 201);
      },
      openapi: {
        summary: "Add a field",
        description: `Types: ${registeredFieldTypes().join(", ")}. Without a \`name\` the field is named after its label (\`Next contact\` → \`next_contact\`, \`next_contact_2\` when that is taken). A required field over existing records needs a default, which is written into them. A unique field is always indexed.`,
        tags,
        parameters: [pathParam("id", "Model id.")],
        requestBody: jsonBody(fieldBodySchema(true)),
        responses: {
          "201": okJson(
            { type: "object", properties: { model: ref("Model") } },
            "The model, with the field.",
          ),
          "403": okJson(ref("Error"), "Needs `models:manage` and a session."),
          "404": okJson(ref("Error"), "No such model."),
          "409": okJson(
            ref("Error"),
            "The name is taken, or existing records cannot take the rule.",
          ),
          "422": okJson(ref("Error"), "The name, type, options or default are not acceptable."),
        },
      },
    },
    {
      method: "POST",
      path: "/models/:id/fields/reorder",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const body = await readJsonObject(context.request);
        const order = optionalStringArray(body, "order");
        if (!order) throw CrmError.validation('"order" has to list the field ids.');
        const model = await crm.models.reorderFields(context.params.id ?? "", order, actor);
        return json({ model });
      },
      openapi: {
        summary: "Reorder the fields",
        description:
          "Every active field's id, in the order wanted. Order is presentation; no data changes.",
        tags,
        parameters: [pathParam("id", "Model id.")],
        requestBody: jsonBody({
          type: "object",
          required: ["order"],
          properties: { order: { type: "array", items: { type: "string" } } },
        }),
        responses: modelWriteResponses(),
      },
    },
    {
      method: "PATCH",
      path: "/models/:id/fields/:field",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const body = await readJsonObject(context.request);
        // The name is the key in every record and never changes; a body
        // that carries one is refused rather than quietly stripped, so a
        // caller who meant to rename learns that renaming is not a thing.
        if ("name" in body)
          throw CrmError.validation(
            '"name" cannot change: it is the key in every record. Change the label instead.',
            { fields: { name: "cannot change" } },
          );
        const patch: FieldPatch = fieldPatch(body);
        const type = optionalString(body, "type");
        if (type !== undefined) patch.type = type as PanelFieldType;
        const model = await crm.models.updateField(
          context.params.id ?? "",
          context.params.field ?? "",
          patch,
          actor,
        );
        return json({ model });
      },
      openapi: {
        summary: "Change a field",
        description:
          "Label, description and options are free. `required`, `unique` and a type change are checked against every stored value first and refused with a 409 that names what is in the way — nothing is changed when they are. A locked field keeps its type.",
        tags,
        parameters: [pathParam("id", "Model id."), pathParam("field", "Field id or name.")],
        requestBody: jsonBody(fieldBodySchema(false)),
        responses: modelWriteResponses(),
      },
    },
    {
      method: "DELETE",
      path: "/models/:id/fields/:field",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const model = await crm.models.removeField(
          context.params.id ?? "",
          context.params.field ?? "",
          actor,
        );
        return json({ model });
      },
      openapi: {
        summary: "Remove an archived field and its values",
        description:
          "The one schema change that loses data, two steps from a working field: archive first, then remove.",
        tags,
        parameters: [pathParam("id", "Model id."), pathParam("field", "Field id or name.")],
        responses: modelWriteResponses(),
      },
    },
    {
      method: "POST",
      path: "/models/:id/fields/:field/archive",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const model = await crm.models.archiveField(
          context.params.id ?? "",
          context.params.field ?? "",
          actor,
        );
        return json({ model });
      },
      openapi: {
        summary: "Archive a field",
        description:
          "It leaves the form and the table; the values stay in every record. Reversible. A locked field cannot be archived.",
        tags,
        parameters: [pathParam("id", "Model id."), pathParam("field", "Field id or name.")],
        responses: modelWriteResponses(),
      },
    },
    {
      method: "POST",
      path: "/models/:id/fields/:field/restore",
      source: "core",
      handler: async (context) => {
        const actor = admin(context);
        const model = await crm.models.restoreField(
          context.params.id ?? "",
          context.params.field ?? "",
          actor,
        );
        return json({ model });
      },
      openapi: {
        summary: "Restore an archived field",
        tags,
        parameters: [pathParam("id", "Model id."), pathParam("field", "Field id or name.")],
        responses: modelWriteResponses(),
      },
    },
  ];
}

/** The optional field attributes a create and a patch share. */
function fieldPatch(body: JsonObject): FieldPatch {
  const patch: FieldPatch = {};
  const label = optionalString(body, "label");
  if (label !== undefined) patch.label = label;
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== "string")
      throw CrmError.validation('"description" has to be a string or null.');
    patch.description = body.description as string | null;
  }
  for (const key of ["required", "unique", "indexed"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean")
      throw CrmError.validation(`"${key}" has to be true or false.`);
    patch[key] = body[key] as boolean;
  }
  if (body.defaultValue !== undefined) patch.defaultValue = body.defaultValue as JsonValue;
  if (body.options !== undefined) {
    if (typeof body.options !== "object" || body.options === null || Array.isArray(body.options)) {
      throw CrmError.validation('"options" has to be an object.');
    }
    patch.options = body.options as JsonObject;
  }
  return patch;
}

function fieldBodySchema(create: boolean): JsonObject {
  return {
    type: "object",
    ...(create ? { required: ["type"] } : {}),
    properties: {
      ...(create
        ? {
            name: {
              type: "string",
              description:
                "The key in the record: lowercase, digits, underscores. Made from the label when omitted; fixed once created.",
            },
          }
        : {}),
      type: { type: "string", enum: registeredFieldTypes() },
      label: { type: "string" },
      description: { type: ["string", "null"] },
      required: { type: "boolean" },
      unique: { type: "boolean" },
      indexed: { type: "boolean" },
      defaultValue: {},
      options: {
        type: "object",
        description:
          '`select`/`multiselect`: `{ options: ["a", { value, label }] }`; `relation`: `{ target: <model id or slug>, multiple }`; `number`: `{ min, max, integer }`; text: `{ minLength, maxLength, placeholder }`.',
      },
    },
  };
}

function modelWriteResponses(): JsonObject {
  return {
    "200": okJson(
      { type: "object", properties: { model: ref("Model") } },
      "The model, as it is now.",
    ),
    "403": okJson(ref("Error"), "Needs `models:manage` and a session."),
    "404": okJson(ref("Error"), "No such model or field."),
    "409": okJson(
      ref("Error"),
      "The stored data cannot take the change; `details` says what is in the way.",
    ),
    "422": okJson(ref("Error"), "The change is not acceptable."),
  };
}
