# AGENTS.md

A NestJS 12 template for business applications: pnpm and Turborepo, the API in
`apps/api`, the web app in `apps/web` (components in `packages/ui`), the typed
client in `packages/api-client`.

Before changing code in `apps/api`, read [apps/api/AGENTS.md](apps/api/AGENTS.md);
in `apps/web` or `packages/ui`, [apps/web/AGENTS.md](apps/web/AGENTS.md).

## Whose repository is this?

<!-- template-only begin -->
**The template itself:** also read
[Working on the template](#working-on-the-template). A project made from it has
no such section, and reads this instead:

<!-- template-only end -->
A project made from the
[nestjs-monorepo](https://github.com/lamberto15/nestjs-monorepo) template
(`pnpm create nestjs-monorepo`). `template.json` names its release.

- **Your code goes where the template has nothing:** business records in
  `apps/api/src/features/<name>`, a capability of your own in a new
  `apps/api/src/modules/<name>`, new files in the web app.
- **`core`, `iam` and the shipped modules are the template's.** Extend them
  ([docs/extending.md](docs/extending.md)); an edit is a conflict on the next
  upgrade. When an edit is the only way, keep it small, say why in its commit,
  and tell the developer which extension point is missing.
- **The rules below hold.** The template's decisions
  ([docs/decisions.md](docs/decisions.md)) are the reasons it is as it is. The
  project's own go in a section of their own, here.

## Tasks

Each has a skill in `.agents/skills` (`.claude/skills` links to them):

| Task | Skill | Page |
| --- | --- | --- |
| Add a record, a field or a business rule | `template-add-feature` | [adding-a-feature](docs/adding-a-feature.md) |
| Change what a shipped module does | `template-extend-module` | [extending](docs/extending.md) |
| Remove a module or a feature | `template-remove-module` | [removing-a-module](docs/removing-a-module.md) |
| Take a later release of the template | `template-upgrade` | [upgrading](docs/upgrading.md) |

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
12. **Texts go through the catalogs** (`<module>/i18n/en.json`,
    `apps/web/src/locales/en`), never hard-coded, though English is the only
    language for now.

## Commands

```bash
pnpm install
pnpm services:up          # PostgreSQL and Redis
pnpm run setup            # writes apps/api/.env, with generated keys
pnpm dev                  # the API on http://localhost:3000, the web app on http://localhost:5173
pnpm feature:add <name> --fields "…" --addons …
pnpm module:list          # what can be removed
pnpm module:remove <name> # a dry run; --apply does it
```

All of them: [docs/commands.md](docs/commands.md).

**After a change:** of a `*.tables.ts` or a record's fields, `pnpm --filter api
db:generate --name <what>`; of a route or schema, `pnpm client:generate`; of a
`*.config.ts`, `pnpm env:example`.

**Before you say it is done:** the tests of what you changed (one file:
`pnpm --filter api test:e2e <path>`), `pnpm lint`, `pnpm typecheck` and
`pnpm knip`. CI runs the whole suite.

`.env` files are the owner's: an agent never writes them (`pnpm run setup`
does, or a copy of `apps/api/env.example`).

## Map

A module's reference is its `README.md`
(`apps/api/src/{core,iam,modules}/<name>/README.md`), and
[docs/modules.md](docs/modules.md) lists them all with one line each. Read the
README before you use or change a module.

- **Start:** [introduction](docs/introduction.md),
  [quickstart](docs/quickstart.md), [first-feature](docs/first-feature.md),
  [getting-started](docs/getting-started.md) (from template to product).
- **How it works:** [architecture](docs/architecture.md),
  [request-lifecycle](docs/request-lifecycle.md), [tenancy](docs/tenancy.md),
  [identity](docs/identity.md), [records](docs/records.md),
  [background-work](docs/background-work.md), [decisions](docs/decisions.md).
- **How to:** [development](docs/development.md),
  [migrations](docs/migrations.md), [testing](docs/testing.md),
  [web-app](docs/web-app.md), and the pages under Tasks.
- **Look up:** [commands](docs/commands.md),
  [api-conventions](docs/api-conventions.md), `apps/api/env.example` (every
  setting), `packages/api-client/openapi.json` (every route),
  [pitfalls](docs/pitfalls.md) (mistakes already made).
- **Production:** [deployment](docs/deployment.md),
  [production-checklist](docs/production-checklist.md),
  [security](docs/security.md), [ci](docs/ci.md).

<!-- template-only begin -->

## Working on the template

- **It stays generic.** Weigh every request first, feedback from a project
  included: would most projects use it, or only that one? Only the first goes
  in, in general terms (a company, an invoice), never one project's names, data
  or rules. What one project needs, it builds on an extension point; when none
  fits, the template gets the extension point.
- **The owner decides.** [docs/decisions.md](docs/decisions.md) has the
  decisions with their dates: follow them, and record a new one there.
- **Every module is documented** in its README, in the same shape: what it
  does, how to use it, routes, settings, limits, how to remove it. A change of
  one changes the other. `cd website && pnpm test` checks the pages against the
  code, and `pnpm build` there builds the site. No statement goes in that the
  code or a test doesn't show.
- **Gaps in `turbosheet` and Nestrix** (nestrix-js/nestrix), the owner's
  libraries, are fixed there with a pull request, not worked around here.
- **Git:** commits on `main`, pushed to `origin`; no pull request until the
  owner asks. A required `ci` check stops pull requests; the owner's pushes
  bypass it. A release:
  [docs/upgrading.md](docs/upgrading.md#for-the-templates-maintainer-a-release).
- **A new project gets none of this section.** What only the template uses is
  listed in `tools/starter/starter.mjs`, or marked `template-only` where it is a
  part of a file.
- [PORTING.md](PORTING.md) lists what came from the earlier template
  (`nestjs-monorepo-template`), and what changed on the way.

<!-- template-only end -->
