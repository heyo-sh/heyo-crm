---
"@heyo-sh/heyo-crm": minor
"@heyo-sh/heyo-crm-admin": minor
"@heyo-sh/create-heyo-crm": patch
---

Change the ticked rows instead of allocating them. The selection bar of a
records table offers **Change** in place of **Allocate N**: one dialog to set
any field — a status, a next contact, a team member, the owner — on every
ticked record or on everything the table matches, with another field added if
one change is several. A salesperson may tick and change their own book;
archiving stays the administrator's.

The engine's `POST /clients/bulk` (and `/records/:slug/bulk`) takes
`{ action: "update", data }`: the fields are read as a record's own `PATCH`
reads them, each record gets only the values it does not already have — with
its version guarded, a timeline line with before and after and a `.updated`
event — and a record that already has them is skipped, so looping on
`remaining` over "all matching" ends. A unique field cannot be set to one value
on many records. The owner field is an administrator's session's and moves
the records as allocations, one batch per previous owner, with the same
history and webhooks as the Allocate dialog. **Allocate** in the table's bar
— a number from the whole result — is unchanged.
