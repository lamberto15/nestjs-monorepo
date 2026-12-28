# Why it is built this way

The choices behind the template, each with its reason. They are the template owner's. A project made from it keeps the rules in [AGENTS.md](../AGENTS.md), and writes its own decisions in a section of its own.

## Shape

- **Everything is on by default.** `app.module.ts` lists every module, and you delete what you don't want. A deleted module can't be half switched on.
- **No sample feature ships.** `src/features` starts empty, so a new project has nothing to delete first. The generator is proved by a generated test fixture that may not drift from it. The hand-written example is `apps/api/test/fixtures/test-items`.
- **Features come from a generator,** a Nest schematics collection. What it writes is plain NestJS code that you own.
- **The template stays generic** (2026-11-20). Every request is weighed first: would most projects use it, or only that one? What one project alone needs, it builds on an extension point. When none fits, the template gets the extension point, not the feature.
- **English only for now.** Texts are in catalogs from the start (`<module>/i18n/en.json`), so a language is added, not retrofitted.

## Tenants

- **Row-level security, one schema.** Modules ask the tenancy module for the tenant's database and never know the mode. Schema-per-tenant and database-per-tenant can come later, behind the same seam, when a customer needs one (2026-11-19).
- **Every tenant table keeps `tenant_id` in every mode,** so a single-tenant project becomes multi-tenant by a switch, not a data migration.
- **A dedicated customer runs the same app** with `TENANCY=single`. Its tenant moves with [three commands](moving-a-tenant.md). The copies of its accounts are independent from then on.
- **PostgreSQL's statistics are kept fresh on every tenant table** (2026-12-27). In a load test, a new tenant imported 60,000 rows into a table of 1.3 million, and each read of one row by its id read all 60,000. The planner knows each tenant on purpose (hiding it makes every tenant an average one), so the migration has PostgreSQL look again sooner.
- **A column withheld from the app moves with its tenant** (2026-12-28). `tenant:export` reads such a table as the maintenance role, filtered on the tenant: a move that skipped the column would lose it, and one that refused the table would have projects leave a credential readable. An operator's export of a tenant is a copy for people, so it leaves the column out.
- **The wall stays in PostgreSQL** (2026-11-25). A tenant filter in every query was weighed and not taken: one forgotten filter is a leak.
- **Readers across tenants keep reading through a migrate** (2026-12-28). Their copies used to be dropped first, so an outside service failed for as long as the migrations took. New copies now take the place of the last ones at the end. They are dropped early only for a migration that changes a column they read, which PostgreSQL allows no other way. The price: a reader's long query can now hold up a migration of its table.
- **A tenant's deactivation is delivered in that tenant** (2026-12-28), not the operator's. A revoked API client is an event of its own, beside its deletion; its reactivation has none until something needs it.

## The API

- **NestJS's own packages first.** Custom code only when nothing fits, with a comment saying why.
- **Repositories everywhere** (2026-11-25), as NestJS's guidance places data access. A service's rules are then tested without a database. A record feature's repository is the engine's `RecordStore`.
- **The user is an explicit parameter,** never request-wide state. A job, a test and a request call a service the same way.
- **CASL stays inside the access service.** Routes and services ask `@nestjs/authorization` policies. A condition is written once, and its SQL is derived from it.
- **No raw SQL.** The query builder checks table and column names, so a rename can't break a query at run time.
- **Every route is limited** per address, then per signed-in caller (2026-11-25).
- **Every request reads its session, account and membership; only the rules are kept in memory** (2026-12-27). So a session that ends or an account that is switched off stops at once. A load test showed the same seven queries at the top of the database's time: four were sign-in policies, which change a few times a year. Those are kept per instance for up to a minute and dropped everywhere on a change, as permissions are. Account and membership became one query.
- **Those queries, and only those, are prepared** (2026-12-27). PostgreSQL spent two thirds of its time planning them anew for every request. The queries of a list stay as they are: a prepared one may get one plan for every tenant, and a big tenant needs its own.
- **Without Redis, requests are refused unless the project says otherwise** (2026-12-28, `REDIS_AWAY`). Refusing keeps every limit. `serve` keeps the app up without the general limits, never without those against guessing. One setting decides it for the limits and for readiness: a process that is not ready gets no request to serve.
- **An event calls the workers over Redis** (2026-12-27), and the look once a second stays for a lost call. Asking the database more often costs the same with nothing to deliver, and `LISTEN` holds a connection that a pooler in transaction mode can't give.
- **A setting may name its own permission** (2026-12-28), in place of `Setting.update`. It covers every write, a person's own preference too, or a preference would step around it. Its action takes no conditions, and a unit-limited API client never holds it: a setting is the tenant's.
- **A unit-limited API client changes nothing that is the whole tenant's** (2026-12-28). A subject lists those actions (`tenantWide`), and business calendars are closed to such clients from now on: a client limited to one unit changing every unit's working hours was a hole. A declaration and not a condition of a policy, so it holds wherever the permission is asked.

## Provider credentials

Of 2026-12-28 unless dated, for [modules/provider-credentials](../apps/api/src/modules/provider-credentials/README.md).

- **A module with a table, not a setting.** A setting is one value for a key and a scope. It can't hold several named accounts, be referenced by a record, or say when it last failed.
- **A failing credential is not replaced** by the platform's: the wrong party would pay, and nobody would see it. [Novu](https://docs.novu.co/platform/integrations) has the same rule.
- **The nearest choice wins,** as GitHub does with [secrets of one name](https://docs.github.com/en/actions/reference/security/secrets). A unit's sub-units don't inherit its choice: whoever pays is named, not derived.
- **The platform's own are the operators' tenant's,** not a level of their own with a second set of routes. Only someone who holds every permission changes them there.
- **Account mail and invitations go through the platform's mail.** A tenant reads what its own provider sends, and an invitation's link proves an address that may have an account elsewhere.
- **A tenant's inbound messages are not taken.** A STOP counts in every tenant, and a tenant could sign one for any number with its own secret.
- **No cache.** One indexed read for each message is cheaper than a change that some process has not heard of.
- **An Integrations page under Settings** (2026-12-29, the owner), as [Genesys Cloud](https://help.genesys.cloud/articles/configure-and-activate-the-transcription-connector-integration/), [Vapi](https://docs.vapi.ai/customization/custom-voices/elevenlabs) and [Dify](https://docs.dify.ai/en/cloud/use-dify/workspace/model-providers) have it. It was a page of keys at the end of the menu, where nobody looked for it. It shows what is not connected too, and whether each account works.
- **The first account of a kind is the default** (2026-12-29). A key that is saved and does nothing looks like a fault.

## Erasing someone who has no account

All of 2026-12-28, for `POST /v1/personal-data/erasures` ([iam/personal-data](../apps/api/src/iam/personal-data/README.md#non-account-subjects-externalpersonaldata)).

- **A permission of its own,** `Access.eraseExternalSubjects`. No seed role gets it, so nobody but an administrator gains it by an upgrade. An API client limited to a unit is refused, whatever its roles: the sections erase in the whole tenant.
- **Off until a section says how its kind is normalised.** Any other kind is a 400 `unknown_subject_kind`. Sections written before the route expect a normalised value: given "+49 (30) 123", they would find nothing, and the route would answer that all is erased.
- **An option no section declares is refused,** before anything is erased. Ignored, a typo would leave something behind that the caller believes is gone.
- **No `Idempotency-Key`.** An erasure repeated erases what is left, so a retry is safe. The key's record would keep a plain digest of the phone number for a day.
- **The audit entry has the subject's key, the options' names and the counts,** never the value, nor what a normalizer said of it.
- **Legal holds stay with the sections,** as in the call. What a hold kept is not erased by itself at its release, as an account's is: that would mean keeping the value.

## The web app

- **The API serves it** (`@nestjs/serve-static`): one image and one origin, so the session cookie needs no cross-site rules. HTTPS and certificates are the host's.
- **The typed client is generated.** The web app can't call a route that doesn't exist.

## What was chosen, and what was not

| For           | Chosen                                                                                                             | Weighed, not taken                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Feature flags | settings ([modules/settings](../apps/api/src/modules/settings/README.md))                                          | OpenFeature (2026-12-02): there is one backend, and its SDK keeps the user in request-wide state. When a project needs another flag backend, it goes behind `settings.enabled()`, with no caller changed. |
| Documents     | Gotenberg, from HTML templates                                                                                     | Carbone (2026-11-18): its free edition fills no images, colours or HTML, so a PDF couldn't carry the tenant's logo                                                                                        |
| Spreadsheets  | `turbosheet`: Excel and CSV, streaming, password-protected files                                                   | separate CSV libraries                                                                                                                                                                                    |
| Observability | the OpenTelemetry API, sent to NestJS Observe or [Nestrix](https://github.com/nestrix-js/nestrix) by configuration | Sentry, prom-client and a `GET /metrics` route                                                                                                                                                            |

**Production traces leave out the calls of the app's own services** (2026-12-28), and development shows them. They were a third of what tracing costs a request. The requests, queries, outgoing calls, jobs and errors that find a problem are always there; `NESTRIX_METHODS=on` adds the rest while you look into one. Not a lower sample rate: that saves the Nestrix server's disk, and the app next to nothing.

`turbosheet` and Nestrix are open-source projects of the template's owner. A gap in either is fixed there, not worked around here.

## What it leaves out

- **Operations.** No monitoring, backups, load tests, proxies or deploy pipelines: they are your platform's. The one exception is `publish.yml`, which publishes the image (2026-11-19).
- **Analytical reporting.** The app has lists, exports and scheduled exports. Dashboards over history belong in a store fed by replication.

## Distribution

- **`pnpm create nestjs-monorepo` gives a copy you own, connected to the template** (2026-11-19). So a project may merge a later release, best-effort, with no compatibility promised. A package you depend on would have made the code not yours.
- **The copy is clean** (2026-12-26): one commit per release instead of the template's history, and none of the files only the template uses. The template keeps its own history on `main`, and each release is also a commit on the branch `starter`, which is what a project clones and merges.
- **MIT** (2026-12-19), commercial use included. It was PolyForm Noncommercial until v0.9.0.
