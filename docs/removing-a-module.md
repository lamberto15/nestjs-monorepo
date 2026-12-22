# Removing a module

Every module is on by default ([AGENTS.md](../AGENTS.md), "Decisions"): an
adopter drops what the app won't use. A module is its folder and its line in
`apps/api/src/app.module.ts` (rules 2 and 3), so removing one is deleting both,
then regenerating what was derived from it. Its tables stay (below).
`tools/module.mjs` does that, and first says what it would do.

```bash
pnpm module:list                     # every module above core, and who uses it
pnpm module:remove forms             # a dry run: what would go, nothing changes
pnpm module:remove forms --apply     # does it
```

A module is named by its folder: `forms`, `modules/forms`, `iam/sso`,
`features/invoices`. A bare name must belong to one level only. `core` is never
removed: it is always there.

## It refuses while anything uses the module

Who uses whom is read from the imports, by the same code the dependency rule
is checked with (`apps/api/test/module-graph.ts`, used by
`src/module-graph.spec.ts`). The removal is refused, with each place listed,
when the module is used by:

- another module's code;
- the app's other code: `src/cli`, `src/demo`, `main.ts`, `openapi-dump.ts`;
- a test outside its folder (another module's spec, `apps/api/test`);
- the feature generator: its templates (`apps/api/schematics`), or another
  add-on's `<name>.addon.js` naming it;
- the web app outside the module's own pages (below), or a browser test
  that is not the module's own;
- with `--drop-tables`, the kept tables of a module removed before
  (`apps/api/src/removed`) that import it.

A web file also blocks it when it imports a name that one of the module's
marked blocks (below) exports: once the block is gone, that file would not
build.

The refusal says what to do for each kind of place: the modules that use it,
directly or through another, in an order they can be removed in (`pnpm
module:remove modules/tags --apply, then … modules/automations`); a web file, to mark its
part that is only the module's `capability:<name>` or change it; a test, to
move it into the module's folder. Then run it again. `pnpm module:list` shows
what can go right away.

What a module needs so that nothing else must change when it goes:

- **Its tests are its own.** A test of a module's hook or section lives in
  that module's folder, not in the module that calls it: a record add-on's
  `merged` hook is tested in its own spec (`mergeTestItems()`, `test/records.ts`),
  a `@PersonalData` section in `<name>.personal-data.e2e-spec.ts`
  (`personalDataSection()`, `test/personal-data.ts`).
- **Its fixtures are its own:** `apps/api/test/fixtures/<name>/` goes with it,
  then `db:generate:fixtures` writes what that drops.
- **Its add-on is its own:** `<name>.addon.js` (adding-a-feature.md); the
  fixture generated with every add-on (`test/fixtures/generated-feature`) is
  generated again without it.
- **Its part of a shared web file is marked** `capability:<name>` (below).
- **What it alone calls in another module or a shared file is `@public`**
  (knip's tag), with the reason: an extension point or helper that stays
  when the module goes (`ReadOnlyPerCall` in `modules/mode`, which `mcp`
  takes). Otherwise knip reports it as unused once the module is gone.

## Its tables stay

A shipped module's tables are not dropped. Its `*.tables.ts`, with the files
of its folder they import (the types of their JSON columns), move to
`apps/api/src/removed/<name>/`, at the same depth, so their imports still
resolve; drizzle-kit's glob (`src/**/*.tables.ts`) still finds them, so no
migration is written and the tables stay in the database, rows and all. Nothing
imports them (knip.jsonc takes the folder as an entry; the module graph and
its layers leave it out); the tenant wall still covers them, as their
policies stay.

Why: the template keeps one migration history for every module. A later
release may ship a migration that changes a module's table (v0.7.0 rebuilt an
index of `report_schedules`; a later one adds a column to `ai_runs`). Had the
removal dropped that table, the merge would bring the migration with no
conflict and `node dist/migrate` would then fail on the missing table,
stopping the deploy; drizzle-kit's only remedy deletes migrations the
database already ran. With the tables kept, every later migration applies,
and git applies the release's change to a kept file at its new path
([upgrading](upgrading.md)).

When a module is removed later whose files kept tables import (a `references()`
to its table, a type), those files are kept beside them in the same way.

`--drop-tables` drops them instead, as a migration (`db:generate --name
remove-<name>`), with their data: only for a project that takes no more
releases, and it says so. A feature (`features/<name>`) is the project's own,
which no release migrates: its tables are dropped by default. To drop kept
tables later, delete `apps/api/src/removed/<name>` and run `pnpm db:generate`.

## What it removes

| What                  | How it is found                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The folder            | `apps/api/src/<level>/<name>`: routes, services, config, texts, tests, README, add-on; and `apps/api/test/fixtures/<name>`. Its tables' files move to `apps/api/src/removed/<name>` (above).                                                                                                                                   |
| `app.module.ts`       | Read with the TypeScript compiler: the imports from the folder and their entries in `imports: [...]`. A comment above an entry goes with it when it heads that entry alone.                                                                                                                                                     |
| The web app's part    | `apps/web/src/features/<f>`, where `<f>` is the module's name or its route's (`naming-series` for `/v1/naming-series`): its pages, nav entry and tests; `routes/_app/<f>/`, and other `routes/` files built from it alone (or with the gate, `requirePermission`); `locales/<lng>/<f>.json`; `apps/web-e2e/test/<f>.spec.ts`.   |
| Marked blocks         | Code a module adds to a shared web file sits between `// capability:<name> begin` and `// capability:<name> end` (`{/* … */}` in JSX). The blocks go; the file stays, unless every line of it was marked: then it goes too.                                                                                                     |
| Doc lines             | A line that is only a link to the module (a list entry). A sentence that links to it is listed for you to rewrite.                                                                                                                                                                                                              |
| The raw SQL allowlist | The entries of its files (`tools/ci/raw-sql.allow.json`).                                                                                                                                                                                                                                                                       |
| The layers' allowlist | The entries of its files and its folder in `src/module-graph.spec.ts` (`MAY_QUERY`, `QUERY_ENGINES`): the spec fails on one whose file is gone.                                                                                                                                                                                 |
| knip.jsonc patterns   | An `entry`, `project` or `ignore` pattern that matches only its files: knip reports a pattern that matches nothing.                                                                                                                                                                                                             |
| npm dependencies      | A package its files (or its marked blocks) import that nothing left in the workspace imports, requires, resolves or mocks, nor `tools/`, nor the workspace's scripts or JSON configs; with its `@types/` package. `pnpm remove` takes them out of `package.json` and the lockfile.                                              |

Then `--apply` runs the generators, never hand-writing what they write:

1. `pnpm --filter <workspace> remove <packages>`: the npm dependencies above.
2. For an add-on, `pnpm --filter api feature:add` with the options in
   `test/fixtures/generated-feature.options.json`, the ones its drift test
   reads; then `pnpm --filter api db:generate:fixtures` (also when the module
   had fixtures of its own).
3. Only with `--drop-tables` (or for a feature): `pnpm --filter api db:generate
   --name remove-<name>`, the migration that **drops its tables**. Applied on
   the next deploy, it deletes them with their data: export what must be kept
   first, and read the SQL. Before anything is deleted, `pnpm db:generate` runs
   once: a change of another table that has no migration yet gets its own.
4. `pnpm env:example`: its variables leave `env.example`.
5. `pnpm client:generate`: its routes leave the OpenAPI document and the typed
   client.
6. The web route tree (`apps/web/src/routeTree.gen.ts`), as `pnpm feature:add`
   does.

The dry run lists all of it: the tables, the variables, the routes, the web
files, the allowlist entries, the knip patterns and the dependencies, the
module README's own removal note, the docs and the `PORTING.md` lines that
name it.

Last, `--apply` runs `pnpm knip` and prints what it still reports: most
likely an export of a shared file that only the module called. That one is
reported, not removed: whether it is dead code or an extension point kept for
other callers is yours to decide (delete it, or tag it `@public` with the
reason, as `ReadOnlyPerCall` in `modules/mode` is), and `knip --fix` would
only drop the `export` keyword, leaving code the lint then fails on.

After `--apply`, run `pnpm build && pnpm lint && pnpm knip && pnpm test &&
pnpm test:e2e`, then commit the removal with what was regenerated.
