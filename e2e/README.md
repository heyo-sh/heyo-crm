# End-to-end scenarios

The release gate. Every scenario runs against a project written by the
**packed** generator, installed from the packed engine and panel, built for
production and served by `wrangler dev` with a local D1, R2 and queue. See
[CONTRIBUTING.md](../CONTRIBUTING.md#end-to-end) for how to run it.

| Scenario | What it proves                                                                    | File                                                                                 |
| -------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| E2E-01   | The installer and the first run                                                   | [`creator.spec.ts`](creator.spec.ts)                                                 |
| E2E-02   | The first account is the administrator, then registration is closed               | [`bootstrap.setup.ts`](bootstrap.setup.ts), [`auth-team.spec.ts`](auth-team.spec.ts) |
| E2E-03   | The team joins by invitation; roles, passwords, deactivation                      | [`auth-team.spec.ts`](auth-team.spec.ts)                                             |
| E2E-04   | A model configured in the panel                                                   | [`models-records.spec.ts`](models-records.spec.ts)                                   |
| E2E-05   | A client added and edited by hand                                                 | [`models-records.spec.ts`](models-records.spec.ts)                                   |
| E2E-06   | 250 clients imported through the panel                                            | [`import.spec.ts`](import.spec.ts)                                                   |
| E2E-07   | Bad rows, duplicates, the odd CSV, the schema moving under a draft                | [`import.spec.ts`](import.spec.ts)                                                   |
| E2E-08   | An update import changes the mapped field and nothing else                        | [`import.spec.ts`](import.spec.ts)                                                   |
| E2E-09   | The main flow: 250 → Anna 100 / Bartek 100 / pool 50 → a registration in the SaaS | [`allocation.spec.ts`](allocation.spec.ts)                                           |
| E2E-10   | The number, the filter, idempotency and no partial allocation                     | [`allocation.spec.ts`](allocation.spec.ts)                                           |
| E2E-11   | Two administrators allocating at once                                             | [`allocation.spec.ts`](allocation.spec.ts)                                           |
| E2E-12   | Release, reassign, and what a leaver leaves behind                                | [`allocation.spec.ts`](allocation.spec.ts), [`auth-team.spec.ts`](auth-team.spec.ts) |
| E2E-13   | The seal between two books, and around the SaaS's key                             | [`permissions.spec.ts`](permissions.spec.ts)                                         |
| E2E-14   | Selection scopes, the archive and deleting for good                               | [`models-records.spec.ts`](models-records.spec.ts)                                   |
| E2E-15   | The API for the SaaS: keys, events, matching                                      | [`integration.spec.ts`](integration.spec.ts)                                         |
| E2E-16   | Webhooks out: signature, outbox, retry, dead state, replay, cron                  | [`integration.spec.ts`](integration.spec.ts)                                         |
| E2E-17   | The main flow against a deployed staging environment                              | [`deployment.spec.ts`](deployment.spec.ts)                                           |
| E2E-18   | Screens, the keyboard, mobile and accessibility                                   | [`ui.spec.ts`](ui.spec.ts)                                                           |

E2E-17 is not part of `bun run test:e2e`: it runs with
`bun run test:e2e:staging` against the environment named in
`HEYO_E2E_STAGING_URL`, and in CI as the hand-started **Staging smoke**
workflow.

`helpers/` holds what the specs share: the people (`accounts.ts`), an API
client that speaks like the panel (`api.ts`) and one that speaks like the
SaaS (`saas.ts`), read-only access to D1 (`db.ts`), CSV fixtures
(`imports.ts`), the harness (`starter.ts`) and a webhook receiver that
verifies signatures with its own HMAC (`webhook-receiver.ts`).
