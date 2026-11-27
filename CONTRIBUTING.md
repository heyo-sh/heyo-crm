# Contributing to Heyo CRM

Thanks for helping improve Heyo CRM. Contributions can cover the engine, the
admin panel, the generator, docs, tests or the end-to-end suite.

## Before opening an issue

Search existing issues and discussions first. Use an issue for a reproducible
bug or a scoped proposal; use GitHub Discussions for questions and early ideas.
Security vulnerabilities must be reported privately as described in
[SECURITY.md](SECURITY.md).

## Local setup

Heyo CRM is a Bun workspace. Use the version declared in `package.json`.

```bash
bun install --frozen-lockfile
bun run lint
bun run knip
bun run typecheck
bun test
bun run templates --check
bun run build
```

`bun run quality` runs all of them. The workspace contains:

- `packages/heyo-crm` — the engine: configuration, HTTP, auth, database
  adapters, outbox, jobs, CLI, and the system migrations in `migrations/`.
- `packages/heyo-crm-admin` — the bundled panel.
- `packages/create-heyo-crm` — the generator, its template and the layers.

`bun run example smoke` generates the ignored example under `examples/` from
**packed tarballs** of the three packages, installs it with a real package
manager, boots the dev server inside workerd and asserts the HTTP contract.
`bun run example build` separately checks `typecheck` and the production
build. Both run in CI; they are separate from `quality`. The example is not a
workspace and does not change the root lockfile. `bun run example reset`
removes it so a template change is regenerated.

## End to end

`bun run test:e2e` is the release gate; [e2e/README.md](e2e/README.md) lists
its scenarios. It needs
Chromium once (`npx playwright install chromium`) and then runs on its own:
the `harness` project builds the packages, generates
`.heyo-playground/e2e/heyo-crm-e2e` with the **packed** generator, installs
it from the packed engine and panel, type-checks and builds it, migrates
two local databases and starts two Workers on `wrangler dev` — the shared
installation on `:4340` and an empty one on `:4341` for the scenarios that
need "nobody has registered yet". The `bootstrap` project registers the
administrator and invites Anna and Bartek through the panel and saves their
browser states; the `chromium` project is every `e2e/*.spec.ts`, in one
worker and in file order. Teardown stops the Workers; the logs stay under
`.heyo-playground/e2e/state/`.

- Tests talk to the panel like a person, to the API like the SaaS
  (`helpers/saas.ts`, with a key), and to D1 directly
  (`helpers/db.ts`, read-only) where a scenario needs proof that nothing
  was half-written. A receiver for webhooks runs in the test process
  (`helpers/webhook-receiver.ts`) and verifies signatures with its own
  HMAC, not the engine's.
- No retries, no sleeps for their own sake: wait on a state, a delivery or
  an answer. A flaky allocation is a bug in the allocation.
- Data is synthetic (`example.test`) and prefixed per scenario, so counts
  are asserted within one import or a book, never over the whole installation.
- `HEYO_E2E_SKIP_BUILD=1` and `HEYO_E2E_SKIP_TYPECHECK=1` shorten a local
  loop; `HEYO_E2E_FRESH=1` regenerates the project after a template change;
  `HEYO_E2E_VISUAL=1` compares screenshots against committed baselines
  (taken in the pinned Chromium environment, approved by a person, never
  written by a failing run). `bun run test:e2e:release` adds Firefox and
  WebKit for the scenarios tagged `@cross-browser`.
- `bun run test:e2e:staging` runs `e2e/deployment.spec.ts` against a
  deployed environment named in `HEYO_E2E_STAGING_URL` (see the file's
  header for the other variables); it refuses an origin whose host does not
  say "staging" and skips — reported as skipped, never as passed — when the
  variable is absent. In CI it is the `Staging smoke` workflow, started by
  hand with the `staging` environment's secrets.

## The rules review checks

These are binding, not advisory:

- A new server module has a counterpart in Heyo CMS, or a comment saying why
  it does not.
- Every route carries an `openapi` fragment. `CrmError` is the only error
  type. Responses go through `http/respond.ts`.
- No side effect outside the outbox. No `fetch` inside a write.
- No `setInterval` in a package. Scheduling only through `crmScheduled` /
  `startJobRunner`.
- Panel: zero runtime dependencies, no local copies of heyo-ui components,
  the size budget in `build.ts`, `GET /panel` as the only source of
  configuration.
- Generator: fragments and overlays; `scripts/examples.ts` from tarballs;
  `scripts/templates.ts --check` with no drift between the engine's
  migrations and the generator's copy.
- A change to `migrations/*.sql` updates `src/schema/system.ts` (the test
  fails otherwise) and is a **new** file — a file that was applied is
  checksummed and must never be edited.
- `bun run quality` green and `bun run test:e2e` green; a changeset for
  every change to a published package. A failing end-to-end scenario blocks
  the merge and, through `verify`, the release.

## Pull requests

1. Start from an up-to-date `main` and keep the pull request focused.
2. Explain the user-facing effect.
3. Add a regression test for fixes and tests for new public behaviour.
4. Run `bun run changeset` for a user-facing package change and commit the
   generated file. Do not add one for documentation, CI or test-only
   changes.

Avoid committing generated `dist`, `build`, `.react-router`, `.wrangler`,
the generated example under `examples/`, dependency directories, secrets,
`.dev.vars` or local environment files.

## Contribution license

By submitting a contribution, you confirm that you have the right to submit
it and license your contribution under this repository's
[MIT License](LICENSE).
