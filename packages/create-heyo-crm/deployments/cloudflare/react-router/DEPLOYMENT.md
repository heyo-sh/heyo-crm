# Deploying to Cloudflare Workers

No Cloudflare account is needed to run the project locally: `dev` uses the
local D1, R2 and queue Wrangler keeps under `.wrangler/`. This file is the
runbook for the first real deployment.

## Before the first deploy

1. **Sign in and create the resources.** Nothing here is created for you,
   because each one is a billable resource in your account.

   ```bash
   {{PACKAGE_MANAGER_EXEC}} wrangler login
   {{PACKAGE_MANAGER_EXEC}} wrangler d1 create {{PROJECT_NAME}}
   {{PACKAGE_MANAGER_EXEC}} wrangler r2 bucket create {{PROJECT_NAME}}-files
   {{PACKAGE_MANAGER_EXEC}} wrangler queues create {{PROJECT_NAME}}-jobs
   {{PACKAGE_MANAGER_EXEC}} wrangler queues create {{PROJECT_NAME}}-jobs-dlq
   ```

2. **Put the ids in `wrangler.json`.** Paste the `database_id` that
   `d1 create` printed over the `"local"` placeholder. The bucket and queue
   names already match what you created. Set `vars.APP_ORIGIN` to the
   origin the Worker will be served from (`https://crm.example.com`).

3. **Set the secrets.** These never go in `wrangler.json`.

   ```bash
   {{PACKAGE_MANAGER_EXEC}} wrangler secret put AUTH_SECRET
   {{PACKAGE_MANAGER_EXEC}} wrangler secret put ENCRYPTION_KEY
   ```

4. **Check, build, migrate, deploy** — in that order. The migration goes
   first so the new Worker never meets an old schema.

   ```bash
   {{PACKAGE_MANAGER_RUN}} typecheck
   {{PACKAGE_MANAGER_RUN}} build
   {{PACKAGE_MANAGER_RUN}} db:migrate:remote
   {{PACKAGE_MANAGER_RUN}} deploy
   ```

## Right after the deploy

Open `https://<your-worker>/` **immediately** and register. Until the first
account exists the installation is open to whoever opens it first; the
account created there is the administrator and registration closes behind
it. Confirm with `GET /api/heyo-crm/health`, which answers `"setup": "done"`.

Then, in the panel: create an API key for your SaaS (Settings → API), add
your SaaS's webhook endpoint and send a test (Settings → Webhooks), import
the client list, invite the sales team and allocate.

A redeploy keeps everything: clients, models, allocations, keys, webhooks
and the sessions within their lifetime. Only a migration changes the
schema, and only when you run it.

## The schedule

`wrangler.json` declares two cron triggers, both delivered to the
`scheduled` export in `workers/app.ts`: every minute the outbox is drained to
your webhooks and the deliveries a receiver refused are retried (five
attempts with backoff, then parked as failed in Settings → Webhooks, where
Replay sends them again), and at 03:00 UTC the import files past their
retention are deleted. A write also drains the outbox through `waitUntil`
before the cron, so a webhook normally leaves within the request that
caused it. There is no HTTP cron route to protect with a secret — the clock
belongs to Cloudflare.

`ENCRYPTION_KEY` is what webhook secrets are encrypted with at rest. Set it
once and keep it: changing it makes every stored secret unreadable, and
each receiver has to be subscribed again.

## The queue

Imports are processed from the `JOBS` queue by the `queue` export. A batch
that fails five times lands in `{{PROJECT_NAME}}-jobs-dlq`; the import is
marked failed in the panel rather than left hanging.

## Staging

Run the same flow on an isolated environment before touching production.
`wrangler.json` declares an environment named `staging` with resources of
its own — `{{PROJECT_NAME}}-staging` as the Worker and the database,
`{{PROJECT_NAME}}-staging-files`, `{{PROJECT_NAME}}-staging-jobs` and its
dead letter queue — because Wrangler does not inherit bindings into an
environment, and the production ids must never be the fallback.

```bash
{{PACKAGE_MANAGER_EXEC}} wrangler d1 create {{PROJECT_NAME}}-staging
{{PACKAGE_MANAGER_EXEC}} wrangler r2 bucket create {{PROJECT_NAME}}-staging-files
{{PACKAGE_MANAGER_EXEC}} wrangler queues create {{PROJECT_NAME}}-staging-jobs
{{PACKAGE_MANAGER_EXEC}} wrangler queues create {{PROJECT_NAME}}-staging-jobs-dlq
# Paste the staging database_id over "staging" under env.staging, set its
# APP_ORIGIN, then the secrets — separate values from production:
{{PACKAGE_MANAGER_EXEC}} wrangler secret put AUTH_SECRET --env staging
{{PACKAGE_MANAGER_EXEC}} wrangler secret put ENCRYPTION_KEY --env staging
{{PACKAGE_MANAGER_EXEC}} wrangler d1 migrations apply DB --remote --env staging
CLOUDFLARE_ENV=staging {{PACKAGE_MANAGER_RUN}} build
{{PACKAGE_MANAGER_EXEC}} wrangler deploy
```

The Vite plugin builds for the environment named in `CLOUDFLARE_ENV` and
writes a configuration for exactly that environment next to the bundle, so
`wrangler deploy` after that build is a staging deploy and needs no `--env`.
Then register the first administrator on staging, connect a test receiver
and a test key, import a file, invite two accounts and allocate. The Heyo
CRM repository ships this as a Playwright scenario — `bun run
test:e2e:staging` with `HEYO_E2E_STAGING_URL` pointing here — and it is the
smoke test to run after every deploy. Nothing in it resets a database, and
it refuses an origin whose host does not say "staging".

## Backups, migrations and rollback

- **Export before a schema change.** `wrangler d1 export DB --remote
--output backup.sql` writes the whole database as SQL; keep it with the
  release it belongs to, and restore it once on a scratch database
  (`wrangler d1 execute <scratch> --remote --file backup.sql`) so the
  restore is a thing you have done, not a thing you assume works.
- **Migrate first, deploy second.** Every migration is a new file; one that
  has been applied is checksummed and never edited (`db:status` reports a
  modified one). A new Worker must find the schema it was built for, and an
  old Worker must still work on the new schema — which is why migrations
  add and never drop in the same release.
- **Rolling back the Worker rolls back code, not data.** `wrangler
rollback` returns to the previous version; the migrations it ran under
  stay, which the previous version tolerates because of the rule above. A
  data migration that has to be undone is a new migration, written and
  tested like any other.
- **What to watch.** `GET /api/heyo-crm/health` for the pipeline;
  structured log lines with the request, import, batch and event ids in
  the Workers dashboard (observability is on in `wrangler.json`); the dead
  letter queue for imports that failed five times; **Settings → Webhooks**
  for deliveries parked as failed. None of these carry a note, an email, a
  token, a key or a row of CSV.

## Local administration of the deployed D1

The CLI uses the local D1 unless told otherwise. To run `heyo-crm status`
against production, set `HEYO_D1_REMOTE=1` together with
`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID` and a
`CLOUDFLARE_API_TOKEN` with D1 Edit permission in your shell. Never commit
the token, and never make the switch the default.
