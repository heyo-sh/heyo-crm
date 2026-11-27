---
"@heyo-sh/heyo-crm": minor
"@heyo-sh/heyo-crm-admin": minor
"@heyo-sh/create-heyo-crm": minor
---

Columns changed in the table. A model now has `editableColumns` — the fields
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
