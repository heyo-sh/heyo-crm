<div align="center">
  <h1>Heyo CRM</h1>

  <p>
    <a href="https://npmjs.com/package/@heyo-sh/heyo-crm"><img src="https://img.shields.io/npm/dm/%40heyo-sh%2Fheyo-crm?style=flat&amp;colorA=000000&amp;colorB=000000" alt="npm downloads"/></a>
    <a href="https://www.npmjs.com/package/@heyo-sh/heyo-crm"><img src="https://img.shields.io/npm/v/%40heyo-sh%2Fheyo-crm.svg?style=flat&amp;colorA=000000&amp;colorB=000000" alt="npm version"/></a>
    <a href="https://github.com/heyo-sh/heyo-crm/stargazers"><img src="https://img.shields.io/github/stars/heyo-sh/heyo-crm?style=flat&amp;colorA=000000&amp;colorB=000000" alt="GitHub stars"/></a>
    <img src="https://img.shields.io/badge/Cloudflare%20Workers%20%C2%B7%20D1-000000?style=flat&amp;colorA=000000&amp;colorB=000000" alt="Cloudflare Workers and D1"/>
    <img src="https://img.shields.io/badge/React%20Router-000000?style=flat&amp;colorA=000000&amp;colorB=000000" alt="React Router"/>
  </p>

  <p style="margin-top: 0.375rem;">
    <a href="./packages/heyo-crm/README.md">Documentation</a>
    ·
    <a href="./packages/create-heyo-crm/README.md">Quickstart</a>
    ·
    <a href="./CONTRIBUTING.md">Contributing</a>
  </p>
</div>

## Heyo CRM

A CRM for a sales team working a SaaS funnel. An administrator imports a
client list, allocates exactly N clients from the pool to each salesperson,
and the SaaS reports what those clients did — registered, activated, started
paying, churned — through an HTTP API. Salespeople work their own book and
see what happens to it; the CRM tells the SaaS who looks after whom through
signed webhooks.

One stack, on purpose: **React Router (framework mode) + TypeScript +
Cloudflare Workers**, with D1 for data, R2 for import files and Queues for
import processing. No Cloudflare account is needed to run it locally.

## Get started

Start the creator, name the project and pick a package manager. When it
finishes, start the dev server — it applies the local migrations first — and
register the first account: it becomes the administrator, and registration
closes behind it.

```bash
# pnpm
pnpm create @heyo-sh/heyo-crm

# npm
npm create @heyo-sh/heyo-crm@latest

# Yarn
yarn dlx @heyo-sh/create-heyo-crm

# Bun
bun create @heyo-sh/heyo-crm
```

```bash
cd my-crm
npm run dev                   # migrates the local D1, starts the dev server
open http://localhost:5173/   # redirects to the panel; register the first account
```

Non-interactive:
`npx @heyo-sh/create-heyo-crm@latest my-crm --package-manager pnpm --no-install`.
Node 22.18+ or Bun runs the generated project. The project ships with a
`DEPLOYMENT.md` covering the first deploy, a staging environment, backups and
rollback.

## Configuration

`heyo-crm.config.ts` describes the deployment — where the data lives, where
import files go, which queue processes them, where the secrets come from. The
data model is deliberately **not** in it: Clients, their fields and any model
you add are created in the panel and stored in D1, so a new field is a click
and not a deploy.

```ts
import { heyoCrm } from "@heyo-sh/heyo-crm";
import { crmUsers } from "@heyo-sh/heyo-crm/auth";
import { adminAssets } from "@heyo-sh/heyo-crm-admin";

export const crm = heyoCrm({
  database,
  admin: {
    path: "/admin",
    title: "Acme CRM",
    assets: adminAssets(),
    auth: crmUsers(),
  },
  integration: {
    apiFields: ["name", "email", "phone", "company"],
    encryptionKey: () => secret("ENCRYPTION_KEY"),
  },
  imports: { files, queue },
});
```

One splat route mounts everything — the panel and its API, the API your SaaS
calls, the OpenAPI document and the health check:

```ts
// app/routes/api.heyo-crm.$.ts
import { crmHandler } from "@heyo-sh/heyo-crm/react-router";
import { crm } from "../../heyo-crm.config.ts";

export async function loader(args: { request: Request; context?: unknown }) {
  return crmHandler(crm).loader(args);
}

export const action = loader;
```

```bash
heyo-crm migrate   # apply pending migrations to the local D1
heyo-crm status    # applied, pending and modified migrations
heyo-crm seed      # run the project's seed module
```

The [engine README](packages/heyo-crm/README.md) is the complete reference:
accounts, models, records, imports, allocation, the SaaS API and webhooks.

## What's in the box

- **Accounts and roles.** The first account is the administrator; everybody
  else joins by a single-use invitation link. `admin` and `sales`, with
  per-person access (`edit` / `read`) and scope (`own` / `all`). Sign-in
  lockout, password resets, and the last administrator protected in SQL.
- **Models as rows.** Models and fields are defined in the panel without DDL:
  thirteen field types including relations and team members, schema changes
  checked against the data first, and a `revision` that refuses stale writes.
- **Records.** Server-side filters, sort, search and paging; row-level access
  for salespeople; optimistic versions; a timeline per record; bulk changes
  and archiving over a page or every match.
- **CSV imports.** Upload to R2, a mapping, a preview that writes nothing,
  skip or update policies, processing in idempotent queue batches and a report
  with reasons.
- **Allocation.** Exactly N clients or none — assign, reassign, release — in
  one D1 `batch()` guarded by a `CHECK` constraint and an idempotency key, with
  a history and a sales overview.
- **The SaaS integration.** API keys, `POST /v1/events` matched by external
  id, then email, with an Unmatched queue; `/v1/clients` lookups and upserts;
  and signed webhooks delivered through a transactional outbox with retries
  and replay.
- **A panel with no second deployment.** One bundle with no runtime
  dependencies, served by the same handler and configured at runtime by
  `GET /panel`.

## Packages

| Package                                                | What it is                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [`@heyo-sh/heyo-crm`](packages/heyo-crm)               | The engine: `heyoCrm()`, the HTTP handler, auth, D1/SQLite adapters, outbox, jobs, CLI   |
| [`@heyo-sh/heyo-crm-admin`](packages/heyo-crm-admin)   | The panel: one bundle, zero runtime dependencies, served by the engine's handler         |
| [`@heyo-sh/create-heyo-crm`](packages/create-heyo-crm) | The generator: a React Router project on Cloudflare Workers with D1, R2, Queues and cron |

The architecture is [Heyo CMS](https://github.com/heyo-sh/heyo-cms)'s — the
same router, response envelope, OpenAPI generation, transactional outbox,
signed webhooks, panel bundle mechanics and generator layering. Where the CRM
departs from the CMS (models in D1 rather than in code, `D1.batch()` for
atomic allocation, row-level access for salespeople) the reason is written
next to the code that departs.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local development and contribution
guidelines, and [RELEASING.md](RELEASING.md) for the release workflow.

## License

[MIT](LICENSE)
