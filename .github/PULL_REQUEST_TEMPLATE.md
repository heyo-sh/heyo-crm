## Summary

Describe the user-visible change and link the issue it resolves.

## Validation

- [ ] `bun run quality`
- [ ] `bun run test:e2e`
- [ ] `bun run example smoke` for changes to the generator, its template or its layers
- [ ] I added or updated tests for behaviour changes.
- [ ] I added or updated documentation where the public API changed.

## Release and compatibility

- [ ] Added a changeset for user-facing package changes (or this is CI/docs/tests only).
- [ ] A change to `migrations/*.sql` is a new file, not an edit to an applied one.
- [ ] This is backwards compatible, or the breaking change is clearly described above.
- [ ] No secrets, credentials, `.dev.vars`, `.env` files or local databases are included.
