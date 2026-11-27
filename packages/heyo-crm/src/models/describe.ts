import { mayAssignOwners, permits } from "../access/permissions";
import { isOwnerField } from "../fields";
import type { Actor } from "../types/actor";
import type { FieldDefinition, ModelDefinition } from "../types/models";
import type { PanelField, PanelModel } from "../types/panel";
import { clientSystemFields } from "./clients";
import { activeFields } from "./store";

/**
 * A model as `GET /panel` describes it to the caller.
 *
 * `can` is advisory, the same way it is in Heyo CMS: it decides whether a
 * button is drawn, and the engine decides again — with the row in hand —
 * whether the write happens. Archiving is administrative: a salesperson has
 * no way to make a record disappear. The owner
 * field is read-only for whoever may not move records between people, so
 * a salesperson's card shows whose the client is and offers no way to
 * change it.
 */
export function toPanelModel(model: ModelDefinition, actor: Actor): PanelModel {
  const resource = permissionResource(model);
  const assigns = mayAssignOwners(actor);
  return {
    id: model.id,
    slug: model.slug,
    singular: model.singular,
    plural: model.plural,
    icon: model.icon,
    system: model.system,
    titleField: model.titleField,
    defaultColumns: model.defaultColumns,
    editableColumns: model.editableColumns,
    revision: model.revision,
    fields: [
      ...activeFields(model).map((field) =>
        toPanelField(field, { readOnly: isOwnerField(field) && !assigns }),
      ),
      ...(model.system ? clientSystemFields() : []),
    ],
    can: {
      read: permits(actor, `${resource}:read`),
      create: permits(actor, `${resource}:create`),
      update: permits(actor, `${resource}:update`),
      archive: permits(actor, `${resource}:archive`),
    },
  };
}

function toPanelField(field: FieldDefinition, options: { readOnly?: boolean } = {}): PanelField {
  return {
    id: field.id,
    name: field.name,
    type: field.type,
    label: field.label,
    ...(field.description === null ? {} : { description: field.description }),
    required: field.required,
    unique: field.unique,
    readOnly: options.readOnly === true,
    system: false,
    indexed: field.indexed,
    locked: field.locked,
    position: field.position,
    ...(field.defaultValue === undefined ? {} : { defaultValue: field.defaultValue }),
    options: field.options,
  };
}

/**
 * Clients have permissions of their own (`clients:*`) because API key
 * scopes name them; every other model is a `records:*` question.
 */
export function permissionResource(model: ModelDefinition): "clients" | "records" {
  return model.system ? "clients" : "records";
}
