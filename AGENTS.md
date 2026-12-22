# AGENTS.md

A NestJS 12 backend template: pnpm and Turborepo, the API in `apps/api`, the
web app in `apps/web` (components in `packages/ui`), the typed client in
`packages/api-client`. It is a rewrite of an earlier template
(`nestjs-monorepo-template`): the same capabilities in the structure below.
[PORTING.md](PORTING.md) lists what is here and what changed on the way.

Before changing code in `apps/api`, read [apps/api/AGENTS.md](apps/api/AGENTS.md)
(NestJS's first-party packages and their docs); in `apps/web` or
`packages/ui`, [apps/web/AGENTS.md](apps/web/AGENTS.md).

## In a copy of the template

A repository with a `template` git remote (`git remote`) is a project made
from the template (`pnpm create nestjs-monorepo`), not the template. There:

- **Its code goes where the template has nothing:** business records in
  `apps/api/src/features/<name>` (`pnpm feature:add`), a capability of its
  own in a new `apps/api/src/modules/<name>`, new files in the web app.
- **`core`, `iam` and the shipped modules are the template's.** Extend them
  through what they offer (their `*.config.ts` variables, decorators,
  `forFeature()`/`forRecord()`, events) rather than editing them; drop one
  with `pnpm module:remove`. Every edit of the template's files is a
  conflict on the next upgrade ([upgrading](docs/upgrading.md)). The copy
  is the developer's to maintain; upgrading is their choice, best-effort.
- **When an edit is the only way,** keep it small, say why in its commit,
  and tell the developer which extension point is missing, so they can ask
  the template for it. Before and after such work, run `pnpm template:check`.
- **The rules below hold; the decisions are the template owner's**, kept as
  the reasons the template is as it is. The project's own decisions go in a
  section of their own, and "Git" is the project's to decide.

## Rules

1. **First-party first.** Use the `@nestjs/*` package when one exists, the
   way its documentation shows. Otherwise the standard library for the job.
   Custom code only when nothing fits, with a comment saying why.
2. **One module, one folder.** A module owns its routes, services, tables
   (`*.tables.ts`), environment variables (`*.config.ts`), texts, tests and
   documentation. `app.module.ts` lists the modules; `pnpm module:remove`
   takes one out: its folder and its line there.
3. **No central file a module must edit.** No shared environment schema, no
   schema barrel, no hand-written registry. Tables are found by glob
   (`drizzle.config.ts`), extension points by decorators.
4. **Dependencies go one way:** `core` ← `iam` ← `modules` ← `features`. A
   module may use another of its own level only through what that one
   exports (its module, an exported service, its `forFeature()` or
   `forRecord()`), and only in one direction: no cycles, no reaching into
   another's internals. What would close a cycle is an event instead.
   `src/module-graph.spec.ts` enforces both.
5. **Each rule is written once.** A permission condition, a validation or a
   limit has one definition; everything else is derived from it.
6. **Nothing until it is needed.** No layer, base class, option or helper
   before a second real caller.
7. **Layers:** a controller does HTTP only (params, one service call,
   status codes); a service holds the rules; a repository holds the queries
   (`<name>.repository.ts`); a module wires them.
8. **No raw SQL.** Drizzle's query builder; `sql` only for an expression it
   lacks.
9. **Generate, never hand-write what a command produces:** `pnpm add`,
   `nest g`, `pnpm db:generate`.
10. **Tests prove the change.** Unit tests next to the code; e2e tests run
    against a real PostgreSQL. A ported capability comes with its e2e tests.
11. **Versions are the newest, pinned exactly.** Drizzle comes from its `rc`
    tag.

## Decisions (the owner's, 2026-11-17)

- **The web app is served by the API** (`@nestjs/serve-static`): one image,
  one origin. No Caddy; HTTPS and certificates are the host's job.
- **Everything is on by default:** `app.module.ts` lists every module; an
  adopter deletes what they don't want.
- **The template stays generic** (the owner, 2026-11-20). Every request,
  feedback from a project made from it included, is weighed first: would
  most projects use it, or only that one? Only the first goes in, written in
  general terms (a company, an invoice), never one project's names, data or
  rules. What one project alone needs, it builds on the template's extension
  points; when none fits, the template gets the extension point, not that
  project's feature.
- **Routes stay as they were** in the earlier template, so the web app, the
  typed client and the e2e tests carry over, except where a route was
  awkward: those are redesigned, and each change is listed in PORTING.md.
- **Tenancy is a seam.** Modules ask the tenancy module for the tenant's
  database and never know the isolation mode. Row-level security is the first
  strategy; schema-per-tenant and database-per-tenant are later strategies
  behind the same seam. Every tenant table keeps `tenant_id` in every mode,
  so a single-tenant project becomes multi-tenant by a switch, not a data
  migration.
- **A dedicated customer runs the same app with one tenant** (`TENANCY=single`,
  row-level security on, `tenant_id` kept). A tenant moves to its own server
  with `tenant:export`/`tenant:import` ([moving-a-tenant](docs/moving-a-tenant.md));
  the copies of its accounts are independent from then on. Schema- and
  database-per-tenant wait until a customer needs them (the owner,
  2026-11-19).
- **Repositories everywhere** (the owner, 2026-11-25): every module with
  queries keeps them in a repository, as NestJS's own guidance places data
  access, so a service's rules are tested with a stubbed repository and no
  database. A record feature's repository is the records engine's
  `RecordStore`. The user stays an explicit parameter.
- **Aligned with NestJS's guidance** (the owner, 2026-11-25), beside the
  repositories: row-level security stays the tenant wall and is made
  cheaper, not replaced by a tenant id in every query; the user stays an
  explicit parameter (no `AuthenticationContext`); one app and one image,
  the worker answering its own probes; `GET /health/ready` is added and
  `GET /health` kept; every route is limited per address, then per
  signed-in caller; metrics go through OpenTelemetry only (prom-client and
  `GET /metrics` are gone).
- **Features come from a generator**, a Nest schematics collection (`nest g`).
- **No sample feature ships.** `src/features` starts empty: a new project
  has nothing to delete first. The generator carries its own templates and
  is proved by a generated test fixture that may not drift from it; the
  hand-written reference is `apps/api/test/fixtures/test-items`.
- **Ported by dependency:** core, then tenancy, sign-in and access, then
  records and their add-ons, then the rest, then the web app and the client.
- **English only for now.** Texts still go through the translation catalogs
  (`<module>/i18n/en.json`), never hard-coded, so a language is added by
  adding catalogs and naming it in `LOCALES`.
- **Spreadsheets are `turbosheet`** (the owner's library): Excel and CSV,
  streaming, password-protected files. Imports and exports use it instead of
  separate CSV libraries; a gap in it is fixed upstream, not worked around.
- **Documents are rendered by Gotenberg**, its own container
  (`gotenberg/gotenberg`, the Chromium image), from HTML templates. Carbone
  was weighed on 2026-11-18 and not taken: its free edition fills no images,
  colours or HTML, so a PDF could not carry the tenant's logo and colour.
- **Analytical reporting is not in the app.** The app keeps lists, exports
  and scheduled exports; dashboards over history belong in a store fed by
  replication.
- **Feature flags are settings** (`modules/settings`), in the API and the web
  app (the owner, 2026-12-02). OpenFeature was weighed and not taken: there
  is a single backend, `@openfeature/nestjs-sdk` keeps the user in
  request-wide state (and declares NestJS 11 at most), and the web app
  already reads values the server resolves. When a project needs another
  flag backend, `@openfeature/server-sdk` goes inside `settings.enabled()`
  and `@RequireFlag()` as the provider seam, with no caller changed.
- **Dynamic forms are ported last**, as a leaf module nothing depends on,
  sharing the field definitions of custom fields.
- **CASL stays as the rules engine**, in one file behind the access service;
  routes and services ask `@nestjs/authorization` policies. A condition is
  written once and its SQL derived from it.
- **Observability has two backends, swapped by configuration:** NestJS
  Observe (hosted) or Nestrix (the owner's open-source, self-hosted server).
  Modules use the OpenTelemetry API only, never a backend's SDK. Sentry is not
  ported. Gaps found in Nestrix are filed on its repository
  (nestrix-js/nestrix#49 tracks them) and fixed there with a pull request,
  not worked around here.
- **No bundled operations:** no monitoring, backups, load tests, proxies or
  deploy pipelines. The exceptions: `publish.yml` publishes the image to
  GHCR (the owner, 2026-11-19); `release.yml` publishes
  `create-nestjs-monorepo` to npm for a release tag.
- **The template is distributed** as `pnpm create nestjs-monorepo`
  (`packages/create-nestjs-monorepo`): a clone of a release tag with its
  history, so a project may upgrade by merging a later tag, best-effort, with
  no compatibility promised; `template.json` names the release (the owner,
  2026-11-19).
- **Licence: MIT** (the owner, 2026-12-19), commercial use included;
  PolyForm Noncommercial until v0.9.0.
- **Git:** commits on `main`, pushed to `origin` (the owner, 2026-11-19),
  public since 2026-12-19; no pull request until the owner asks. A
  required `ci` check on `main` stops pull requests; the owner's pushes
  bypass it.

## Commands

```bash
pnpm install
pnpm services:up          # PostgreSQL and Redis (compose.dev.yaml)
pnpm run setup            # writes apps/api/.env from env.example, with generated keys
pnpm dev                  # the API on http://localhost:3000, the web app on http://localhost:5173
pnpm traces:up            # optional: Nestrix on http://localhost:4318, to see where requests spend their time
pnpm feature:add          # a new feature (docs/adding-a-feature.md)
pnpm module:list          # what can be removed (docs/removing-a-module.md)
pnpm module:remove <name> # a dry run; --apply removes it and regenerates
pnpm template:check       # in a copy: the template's files it changed (docs/upgrading.md)
pnpm build && pnpm lint && pnpm test && pnpm test:e2e
pnpm client:check         # after route changes (pnpm client:generate fixes it)
pnpm ops tenant:export <slug> --out <dir>  # a tenant to its own server (docs/moving-a-tenant.md)
```

`.env` files are the owner's: an agent never writes them (`pnpm run setup`
does, or a copy of `apps/api/env.example`).

## Map

A module's reference is its own `README.md`
(`apps/api/src/{core,iam,modules}/<name>/README.md`). The pages in `docs/`
are what comes before them:

- [getting-started](docs/getting-started.md): from a copy of the template to
  a deployed app, in order; start here.
- [architecture](docs/architecture.md): where things are, the four levels,
  how modules extend each other, the processes, how a request flows.
- [development](docs/development.md): setup, commands, tests, migrations,
  the typed client, git hooks, the demo seed.
- [adding-a-feature](docs/adding-a-feature.md): the generator and what it
  writes.
- [removing-a-module](docs/removing-a-module.md): `pnpm module:remove`, what
  it removes and regenerates, and when it refuses.
- [upgrading](docs/upgrading.md): a copy of the template upgraded to a newer
  release, what `pnpm template:check` reports, and making a release.
- [api-conventions](docs/api-conventions.md): versions, errors, validation,
  lists, ETags, idempotency, rate limits.
- [identity](docs/identity.md): accounts, tenants, sign-in, roles and
  permissions, units, audit: which module does what.
- [background-work](docs/background-work.md): queues, scheduled jobs, the
  outbox and events, workflows, mail.
- [deployment](docs/deployment.md): the image, what a deployment needs, what
  the host provides.
- [moving-a-tenant](docs/moving-a-tenant.md): a tenant from a shared server
  to its own, with `tenant:export`, `tenant:import` and `tenant:moved`.
- [ci](docs/ci.md): the workflow and the image build.
- [pitfalls](docs/pitfalls.md): mistakes already made.
