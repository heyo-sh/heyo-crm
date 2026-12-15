# Releasing Heyo CRM

Packages are versioned with [Changesets](https://github.com/changesets/changesets)
and published only by GitHub Actions.

| Package                    | Contents                                     | Published       |
| -------------------------- | -------------------------------------------- | --------------- |
| `@heyo-sh/heyo-crm`        | engine, HTTP handler, adapters, CLI          | 0.1.0 candidate |
| `@heyo-sh/heyo-crm-admin`  | bundled panel                                | 0.1.0 candidate |
| `@heyo-sh/create-heyo-crm` | generator, template, layers, migrations copy | 0.1.0 candidate |

All three packages are MIT and publishable. They are at `0.0.0` in `main`
with the 0.1.0 changesets staged in `.changeset/`; the first **Version
Packages** pull request moves them to 0.1.0 and writes the changelogs. That
does not mean they have been published.

## One-time repository setup

1. In npm, verify that the account creating the token belongs to the `@heyo-sh`
   organization and can publish organization packages. Do not create the
   package in npm's UI: the first release creates it.
2. For the first publish only, create an npm automation or granular token with
   publish access to the packages (or to the `@heyo-sh` scope).
3. In GitHub, create an environment named `npm` and restrict it to `main`. Do
   not add required reviewers: merging a changeset into `main` is the release
   decision.
4. Add the token as the `NPM_TOKEN` secret in that `npm` environment, not as a
   repository-wide secret. The publish job reads it as `NODE_AUTH_TOKEN`. While
   the repository is private on the free plan, environment secrets are not
   available: use a repository secret until it is public.
5. In npm, enable 2FA for the owning account or organization and grant publish
   access only to the required maintainers.
6. Install the organization's `heyo-release` GitHub App on the repository and
   add it to the bypass list of the `main` ruleset. Set the
   `HEYO_RELEASE_CLIENT_ID` variable and the `HEYO_RELEASE_PRIVATE_KEY` secret.
   While the repository is private on the free plan it has no ruleset and no
   Dependabot auto-merge (nothing would require the checks first). The app
   commits the versions to `main`; `GITHUB_TOKEN` cannot bypass the ruleset,
   and the pushes and merges it makes do not start workflows.
7. Once the packages exist on npm, configure their **Trusted Publisher** for
   the `heyo-sh/heyo-crm` repository, the `release.yml` workflow and the `npm`
   environment, then remove `NPM_TOKEN`. The workflow already requests
   `id-token: write`, so publishing continues over OIDC.
   Do not create the configurations ahead of time: npm expires a trusted
   publisher that has not completed a publish within two days, while a
   validated one never expires. Create them right before a release and, under
   **Allowed actions**, also allow `npm publish`; with `npm stage publish`
   alone every release waits for an approval on npmjs.com.
8. Optional, for the **Staging smoke** workflow: create an environment named
   `staging` with the `HEYO_E2E_STAGING_URL`, `HEYO_E2E_STAGING_CONFIRM`,
   `HEYO_E2E_STAGING_ADMIN` and `HEYO_E2E_STAGING_WEBHOOK` secrets described
   in `e2e/deployment.spec.ts`.

## Normal release flow

Merge = release: there is no version pull request and no approval step.

1. For every user-facing change, run `bun run changeset`, choose the smallest
   correct semver bump and commit the generated file with the change.
2. Merge the pull request into `main` (or turn on auto-merge when opening it).
3. The **Release** workflow verifies `main` with the full CI — quality, the
   example matrix and the end-to-end suite. The `heyo-release`
   app then runs `bun run version-packages`, commits the versions and
   changelogs straight to `main`, publishes them to npm and creates the tags
   and GitHub Releases.

A merge without changesets only runs the verification. When several pull
requests land in quick succession, the newest Release run versions all of their
changesets together and the older runs end with a notice. If publishing fails
after the version commit landed, fix the cause and start **Release** by hand on
`main` (Actions → Release → Run workflow): a manual run publishes every version
that is not on npm yet. Re-running the failed run does nothing, because `main`
has moved on.

## Before a release

1. `bun run quality` — prettier, knip, typecheck, tests, `templates --check`,
   build.
2. `bun run example reset`, then `bun run example smoke` and
   `bun run example build`: a project generated from local release tarballs,
   installed with a real package manager, booted inside workerd and checked
   against the HTTP contract, then type-checked and built for production.
   The generated example does not enter the root workspace lockfile.
3. `bun run test:e2e` — the end-to-end suite on a freshly generated project.
   `bun run test:e2e:release` adds Firefox and WebKit.
4. In the generated example, `npx wrangler deploy --dry-run` checks Worker
   packaging without publishing. Remote D1, R2 and Queues still need an
   account-specific check: run the **Staging smoke** workflow against a
   staging deployment.
5. `npm pack --dry-run --json` in **each** publishable package. Verify `dist`,
   `README.md`, `LICENSE`, the engine's `migrations/`, and the generator's
   `templates/`, `deployments/` and `databases/`. No credentials, local
   database, `.dev.vars` or private source maps.
6. Install the resulting tarballs outside the workspace, check
   `heyo-crm --help` and `create-heyo-crm --help`, and scaffold with
   `--no-install`. The panel's peer dependency on the engine must be an exact
   version, not `workspace:*` (npm does not rewrite that protocol when
   packing); `test/pack.test.ts` guards it.
7. Run `bun install --frozen-lockfile` on a clean checkout. Merge the changeset
   only after all checks and credentials/trusted-publisher setup are complete:
   the merge publishes.

Migrations deserve particular care: a file in `migrations/` that was applied
is checksummed, so it is never edited — a change is a new file, mirrored in
`src/schema/system.ts` and copied into the generator by `bun run templates`.
`test/schema.test.ts`, `test/migrations.test.ts` and `templates --check` cover
all three; if one starts failing after a refactor, that is the test doing its
job.

Never publish from a local machine.
