# @heyo-sh/create-heyo-crm

```bash
npm create @heyo-sh/heyo-crm@latest my-crm
# or
npx @heyo-sh/create-heyo-crm@latest my-crm --package-manager pnpm --no-install
```

Three questions — name, package manager, install — and a project that runs:

```bash
cd my-crm
npm run dev   # migrates the local D1, starts the dev server
```

Open <http://localhost:5173/>; it redirects to the panel, which offers to
create the first account. That account is the administrator.

The stack is fixed: React Router in framework mode on Cloudflare Workers,
with D1 for data, R2 for import files and Queues for import processing.
`--template`, `--deployment`, `--database` and `--storage` are refused with
a sentence saying so. Node 22.18+ or Bun runs the generated project; Bun is
not required.

## What it writes

Three layers, each a directory in this package, assembled into one project:

- **`templates/react-router`** — the framework, the redirect at `/`, the one
  route that mounts the CRM, `heyo-crm.config.ts` with two slots.
- **`deployments/cloudflare/react-router`** — the Worker (`fetch`,
  `scheduled`, `queue`), `wrangler.json` with the `FILES` and `JOBS`
  bindings, the cron triggers, the dead letter queue and a `staging`
  environment with resources of its own, the Vite plugin, `DEPLOYMENT.md`
  (first deploy, staging, backups, rollback).
- **`databases/d1`** — the D1 binding for production and for staging, the
  `database` factory that opens Wrangler's local SQLite outside a Worker,
  and the migrations.

The last two contribute `*.fragment` files rather than modules, and the
generator substitutes them into `heyo-crm.config.ts`: a generated project
has **one** configuration file. The migrations are a byte-for-byte copy of
the engine's; `bun run templates --check` in the repository guards it.

The project this writes is the one the repository's end-to-end suite runs:
`bun run test:e2e` packs this package, generates a project with the packed
`bin`, installs it from the packed engine and panel, builds it and drives
it on `wrangler dev`. A file missing from `files` here fails there.

MIT.
