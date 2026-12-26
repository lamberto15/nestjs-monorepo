# Upgrading to a newer release of the template

How to take the template's later fixes and modules into your project, and see first what will conflict. You need it only when you want a newer release.

A project made with `pnpm create nestjs-monorepo` has a `template` remote. Each release is one commit there, with a tag such as `template/v0.25.0`, and you merge it like any branch. `template.json` names the release you are on.

A project older than 0.24.0 has the template's whole history instead, and merges the tags without `template/` ([below](#a-project-older-than-0240)).

**Your copy is yours to maintain.** Upgrading is best-effort. A release promises no compatibility with what you changed, and you may never merge one.

## Keep upgrades cheap

A merge conflicts only where both sides changed the same file.

- **Put your code where the template has nothing:** records in `apps/api/src/features/<name>` ([`pnpm feature:add`](adding-a-feature.md)), a capability in a new `apps/api/src/modules/<name>`, pages in new files of the web app.
- **Use what a module offers instead of editing it:** its variables (`<name>.config.ts`), decorators, `forFeature()`/`forRecord()` and events ([architecture](architecture.md), "How modules extend each other").
- **Drop a module with the command:** `pnpm module:remove <name> --apply` ([removing a module](removing-a-module.md)).

Sometimes you must edit `core`, `iam` or a shipped module. Keep the edit small and say why in its commit. If an extension point is missing, open an issue on the template's repository.

## Your own version tags

Before you tag, put the number in the root `package.json` (`"version": "1.2.3"`) and push. The image is built from that commit, and the web app's user menu shows `1.2.3` beside the commit. Without a `version`, it shows the commit alone.

Tag your versions `v1.2.3`: `publish.yml` then gives the image the tags `1.2.3` and `1.2`. The template's own tags all start with `template/`.

Push a tag by name: `git push origin v1.2.3`. `git push --tags` would send the template's tags too.

## See what you changed

```bash
pnpm template:check                     # what you changed since your release
pnpm template:check template/v0.25.0    # and what merging that tag would conflict in
```

It compares your project with your release's tag:

| Group | What it holds |
| --- | --- |
| Template files you changed | Where a merge may conflict, including a line you deleted by hand |
| Removed | Template files you deleted, and shared files that only lost a dropped module's lines |
| Expected to differ | Files every project changes or a command writes: `package.json`, the lockfile, the README, `app.module.ts`, migrations, `env.example`, the typed client, the route tree and kept tables |
| Your own files | Files the template doesn't have |

With a later tag, it also lists the files the merge would conflict in. It counts your commits only and writes nothing. It only reports, and never fails.

## Merge a release

Take one release at a time, to keep each merge small.

1. Read [its notes](https://github.com/lamberto15/nestjs-monorepo/releases) (what breaks, manual steps, migrations), and preview the conflicts:

   ```bash
   git fetch template
   pnpm template:check template/v0.25.0
   ```

   No `template` remote? A clone of your own repository has none: [add it](#a-clone-without-the-remote).

2. Merge on a branch:

   ```bash
   git switch -c upgrade-0.25.0
   git merge template/v0.25.0
   ```

3. [Resolve the conflicts](#resolve-in-this-order).

4. Prove it, then merge the branch:

   ```bash
   pnpm install
   pnpm --filter api exec drizzle-kit check
   pnpm build && pnpm lint && pnpm typecheck && pnpm test && pnpm test:e2e
   git switch main && git merge upgrade-0.25.0
   ```

Your generated features may no longer compile if the records engine changed. The release's notes say what to change.

### Resolve in this order

Each step needs the one before it.

1. **Files a command writes.** Take the release's side (`git checkout --theirs <file>`, then `git add`). Step 5 writes them again.
   - `pnpm-lock.yaml`, `apps/api/env.example`, `apps/web/src/routeTree.gen.ts`
   - the typed client (`packages/api-client`)
   - the fixtures `apps/api/test/fixtures/generated-feature` and `apps/api/test/fixtures/drizzle`
   - `package.json` versions, but keep your own scripts and dependencies
2. **Files of a module you removed.**

   | What git shows | Do |
   | --- | --- |
   | A file the release changed is "deleted by us" | `git rm <file>` |
   | A change to its kept tables (`apps/api/src/removed/<name>`) | Nothing: git applies it there |
   | A new file lands in `apps/api/src/removed/<name>` ("CONFLICT (file location)") | `git add` it if a kept file imports it, else `git rm` it |

3. **Shared files and your edits.**
   - In `app.module.ts`, `src/module-graph.spec.ts`, `knip.jsonc`, `tools/ci/raw-sql.allow.json` and web files with `capability:` blocks: take the release's changes, without the lines of modules you removed.
   - In a template file you edited: keep both edits, by hand.
4. **Remove again what came back.** Run `pnpm install`. Then run `pnpm module:remove <name> --apply` for each module you removed whose folder the merge brought back. It keeps the tables. If `packages/api-client/openapi.json` still has conflict markers, it warns and finds the module's web pages by name only.
   Links to a removed module also come back, on pages the release changed. They lead nowhere but break nothing: `git grep -n "modules/<name>/README.md"` lists them.
5. **Regenerate:**
   - `pnpm --filter <workspace> remove <package>` for a removed module's dependency that the release's lockfile brought back (`pnpm knip` names it)
   - the generated fixture and its migration ([adding a feature](adding-a-feature.md#examples))
   - `pnpm env:example`
   - `pnpm client:generate`
   - `pnpm build` (the route tree)

### Migrations

Each migration is its own folder (`apps/api/drizzle/<timestamp>_<name>`), so git merges the release's without conflicts. The migrator applies every one the database has not seen, by name.

- **A release's migration must find its tables.** It may change a table of a module you removed. That is why removal [keeps the tables](removing-a-module.md#its-tables-stay). If you dropped them (`--drop-tables`), the migration fails at deploy, the run rolls back and the app does not start. Don't run drizzle-kit's `generate --fix-conflicts`: it would delete migrations the database already ran.
- **Order differs between databases.** A fresh one (CI, e2e tests) runs all migrations by name, yours and the template's mixed by date. A deployed one runs only the new ones. Both work while your migrations touch only your own tables.
- **`drizzle-kit check`** (CI runs it) reports when yours and the template's change the same table in ways that depend on order. That happens only if you changed a template table. Resolve it by hand.

## A clone without the remote

Git doesn't share remotes. In a clone of your own repository, add it once:

```bash
git remote add --no-tags template https://github.com/lamberto15/nestjs-monorepo.git
git config remote.template.fetch '+refs/tags/template/*:refs/tags/template/*'
git fetch template
```

## A copy made by hand

A download, or "Use this template", has nothing to merge against. Add the remote as above, then connect the release you copied:

```bash
git merge --allow-unrelated-histories -s ours template/v0.24.0 -m "chore: connect the template's 0.24.0"
```

`-s ours` keeps every file as it is and records the release as merged. The next merge then brings only what changed after it. Set `template.json` to that release too.

## A project older than 0.24.0

It has the template's whole history, so it merges the tags of that history (`v0.25.0`, without `template/`). They also bring what only the template uses: its site, its release workflows, and the parts between `template-only` marks. A clean copy (`template/v0.25.0`) has none of that. Change to those once:

1. Merge the release's own tag, and [resolve the conflicts](#resolve-in-this-order):

   ```bash
   git fetch template --tags
   pnpm template:check v0.25.0
   git merge v0.25.0
   ```

2. Take out what only the template uses, then the parts between the `template-only begin` and `template-only end` marks that the second command lists:

   ```bash
   git rm -r website tools/starter .github/workflows/docs.yml .github/workflows/starter.yml .github/workflows/release.yml packages/create-nestjs-monorepo
   git grep -n template-only
   ```

3. Connect the clean copy of the same release, and take only those from then on:

   ```bash
   git config remote.template.fetch '+refs/tags/template/*:refs/tags/template/*'
   git config remote.template.tagOpt --no-tags
   git fetch template
   git merge --allow-unrelated-histories -s ours template/v0.25.0 -m "chore: connect the template's 0.25.0"
   ```

   `-s ours` changes no file. The next upgrade is `git merge template/v0.26.0`, like any other project's.

Its own versions stay `app-v1.2.3`, because the template's `v*` tags are in it. The history it has can't be taken out without rewriting its own commits, so leave it.

<!-- template-only begin -->

## For the template's maintainer: a release

1. Set `"version"` in `template.json`, and write the notes in `docs/releases/<version>.md` ([format](releases/README.md)).
   A file only the template uses goes in the list of `tools/starter/starter.mjs`, and a part of a file between `template-only` marks, so that no project gets it.
   Raise the site's packages too (`cd website && pnpm update --latest`, then `pnpm build && pnpm test`): Dependabot doesn't, so that copies get no pull requests for a site they don't publish.
2. Commit and push:

   ```bash
   git add docs/releases/0.2.0.md
   git commit -am "chore(release): 0.2.0"
   git push origin main
   ```

3. Wait until CI passes on that commit and `publish.yml` has built its image (`sha-<commit>`).
4. If `.github/workflows` changed since the last release, push the clean copy yourself. GitHub refuses a changed workflow from `release.yml`'s own token, and the release then skips this step:

   ```bash
   git fetch origin +starter:starter
   node tools/starter/starter.mjs
   git push --atomic origin starter template/v0.2.0
   ```

5. Tag it:

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

Push the tag only once the image exists. The tag's run of `publish.yml` builds no image: it gives the commit's image the version, and fails if there is none. Then rerun it (`gh run rerun`) once the image is published.

`release.yml` checks that CI passed on the tagged commit, that the tag matches `template.json` and that the notes exist. It then pushes the clean copy a project gets (`tools/starter/starter.mjs`), publishes `create-nestjs-monorepo` to npm (trusted publishing, with provenance) and creates the release with the notes ([CI](ci.md)).

<!-- template-only end -->
