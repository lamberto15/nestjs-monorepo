# Removing a module

Every module is on by default. Use `pnpm module:remove` to drop one your app won't use, or a feature of your own. It removes the folder and its line in `apps/api/src/app.module.ts`, then regenerates what came from them.

1. See what can go:

   ```bash
   pnpm module:list                     # every module above core, and who uses it
   ```

2. Run a dry run. Nothing changes:

   ```bash
   pnpm module:remove forms
   ```

   It lists what would go: tables, variables, routes, web files, allowlist entries, knip patterns, dependencies, the docs lines that name the module, and its README's removal note.

3. Apply it:

   ```bash
   pnpm module:remove forms --apply
   ```

4. Rewrite the doc sentences it lists, and read what `pnpm knip` still reports ([below](#then-it-regenerates)).

5. Check, then commit the removal with what was regenerated:

   ```bash
   pnpm build && pnpm lint && pnpm typecheck && pnpm knip && pnpm test && pnpm test:e2e
   ```

Name a module by its folder: `forms`, `modules/forms`, `iam/sso`, `features/invoices`. A bare name must belong to one level only. `core` is never removed.

## It refuses while anything uses the module

The command reads the imports, as `src/module-graph.spec.ts` does. It refuses, and lists each place, when the module is used by:

- another module's code;
- the app's other code: `src/cli`, `src/demo`, `main.ts`, `openapi-dump.ts`;
- a test outside its folder (another module's spec, `apps/api/test`);
- the generator: its templates (`apps/api/schematics`), or another add-on's `<name>.addon.js`;
- the web app outside the module's own pages, or a browser test that is not its own;
- a web file that imports a name exported by one of the module's marked blocks;
- with `--drop-tables`, tables kept from an earlier removal (`apps/api/src/removed`) that import it.

The refusal says what to do at each place. Do it, then run the command again.

| Place | What to do |
| --- | --- |
| Other modules | Remove them first, in the order it gives |
| A web file | Mark the part that is only this module's, or change it |
| A test | Move it into the module's folder |

`pnpm module:list` shows what can go right away.

### Writing a module that removes cleanly

- **Its tests are its own.** A test of a module's hook or section lives in that module's folder. A record add-on tests its `merged` hook in its own spec (`mergeTestItems()`, `test/records.ts`). A `@PersonalData` section is tested in `<name>.personal-data.e2e-spec.ts` (`personalDataSection()`, `test/personal-data.ts`).
- **Its fixtures are its own,** in `apps/api/test/fixtures/<name>/`.
- **Its add-on is its own,** `<name>.addon.js` ([adding a feature](adding-a-feature.md#add-ons)).
- **Its part of a shared web file is marked** `capability:<name>`.
- **What only it calls elsewhere is tagged `@public`** (knip's tag), with the reason: an extension point that stays when the module goes (`ReadOnlyPerCall` in `modules/mode`, which `mcp` uses). Without the tag, knip reports it as unused.

## Its tables stay

A shipped module's tables are not dropped, and their rows stay. Its `*.tables.ts` files, with the files of its folder they import, move to `apps/api/src/removed/<name>/`. So no migration is written, and tenant policies still cover the tables. Files that kept tables import from a module removed later are kept too.

The reason: a later release may change one of these tables. Without the table, `node dist/migrate` would fail and stop the deploy. With it, the migration applies ([upgrading](upgrading.md#migrations)).

| Case | Tables |
| --- | --- |
| A shipped module | Kept |
| A shipped module, `--drop-tables` | **Dropped with their data** by a migration `remove-<name>` |
| A feature of your own | **Dropped with their data** by default |

Use `--drop-tables` only in a project that takes no more releases. To drop kept tables later, delete `apps/api/src/removed/<name>` and run `pnpm db:generate`.

## What it removes

| What | How it is found |
| --- | --- |
| The folder | `apps/api/src/<level>/<name>` and `apps/api/test/fixtures/<name>`. Table files move (above) |
| `app.module.ts` | The imports from the folder and their entries in `imports`. A comment heading one entry goes with it |
| The web app's part | `apps/web/src/features/<f>`, `routes/_app/<f>/`, route files built from it alone (or with `requirePermission`), `locales/<lng>/<f>.json`, `apps/web-e2e/test/<f>.spec.ts`. `<f>` is the module's name or its route's (`naming-series`) |
| Marked blocks | Code between `// capability:<name> begin` and `// capability:<name> end` (`{/* … */}` in JSX). A file that was all marked goes too |
| Doc lines | The module's entry in a list: the link alone, or `[name](link): what it is` on one line. A sentence that links to it is listed for you to rewrite |
| Raw SQL allowlist | The entries of its files (`tools/ci/raw-sql.allow.json`) |
| Layers' allowlist | Its entries in `MAY_QUERY` and `QUERY_ENGINES` (`src/module-graph.spec.ts`) |
| `knip.jsonc` | An `entry`, `project` or `ignore` pattern that matches only its files |
| npm dependencies | Packages (and their `@types/`) that only its files or marked blocks use |

## Then it regenerates

1. `pnpm --filter <workspace> remove <packages>` for the dependencies above.
2. For an add-on, `pnpm --filter api feature:add` to write the generated fixture again, then `pnpm --filter api db:generate:fixtures` (also when the module had fixtures).
3. Only with `--drop-tables` or for a feature: `pnpm --filter api db:generate --name remove-<name>`. **This migration drops the tables on the next deploy.** Export what you must keep, and read the SQL. Before anything is deleted, `db:generate` runs once, so an unrelated table change gets its own migration.
4. `pnpm env:example`: its variables leave `env.example`.
5. `pnpm client:generate`: its routes leave the OpenAPI document and the typed client.
6. The web route tree (`apps/web/src/routeTree.gen.ts`), when web files changed.
7. `pnpm knip`.

What knip still reports is most likely an export of a shared file that only this module called. The command leaves it to you: delete it, or tag it `@public` with the reason. `knip --fix` would only drop the `export` keyword, and the lint then fails. Its "Configuration hints" need nothing: they don't fail the check.

<!-- template-only begin -->
`PORTING.md` is the template's own history. Its lines, and the release notes', can stay.

<!-- template-only end -->

## Next

- [Upgrading](upgrading.md)
