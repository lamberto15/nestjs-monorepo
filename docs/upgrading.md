# Upgrading to a newer release of the template

A project started with `pnpm create nestjs-monorepo` has the template's
history and its `template` remote ([getting-started](getting-started.md),
step 2). A newer release is a tag of that remote (`v0.2.0`), merged like any
branch. `template.json` names the release the project is on; the merge
brings the new one.

**Your copy is yours to maintain.** Upgrading is best-effort: a release
promises no compatibility with what a project changed, and a project may
never merge one. What this page gives is the way to take the template's
later fixes and modules when you want them, and to see beforehand what
will conflict.

## Keep upgrades cheap

An upgrade conflicts only where both sides changed the same file. The
project's own code goes where the template has nothing:

- business records in `apps/api/src/features/<name>` (`pnpm feature:add`,
  [adding-a-feature](adding-a-feature.md)), a capability of your own in a
  new `apps/api/src/modules/<name>`, their pages in new files of the web app;
- what a module offers, instead of an edit of it: its environment variables
  (`<name>.config.ts`), its decorators and `forFeature()`/`forRecord()`, its
  events ([architecture](architecture.md), "How modules extend each other");
- a module you don't want: `pnpm module:remove <name> --apply`
  ([removing-a-module](removing-a-module.md)).

An edit of `core`, `iam` or a shipped module is sometimes the only way. Keep
it small, and say in its commit why. When it is missing an extension point,
an issue on the template's repository brings one in a later release, and the
edit goes away.

## Your own version tags

The template's `v*` tags come with the clone and with `git fetch template
--tags`, so `v0.10.0` is taken already, and yours would clash with a later
release's. Tag your versions `app-v1.2.3`: `publish.yml` gives the image
`1.2.3` and `1.2` for it as for a `v*` tag, and `release.yml` runs only in
the template's repository. Push a tag by its name
(`git push origin app-v1.2.3`): `git push --tags` would send the template's
tags too.

## See what you changed

```bash
pnpm template:check            # what you changed since your release
pnpm template:check v0.10.0    # and what merging that later tag would conflict in
```

It compares the project with the release's tag and sorts the differences,
each file named:

- **template files you changed**: where an upgrade may conflict, a line you
  deleted by hand included;
- **removed**: template files you deleted, and shared files that only lost a
  dropped module's lines (what `module:remove` takes out: its
  `capability:` blocks, its doc links, its allowlist and knip entries);
- **expected to differ**: what every project changes or a command writes
  again (`package.json`, the lockfile, `app.module.ts`, the migrations,
  `env.example`, the typed client, the route tree, the names people see, the
  kept tables in `apps/api/src/removed`, `SECURITY.md`, `CONTRIBUTING.md` and
  the issue forms, which are the template's own until you replace them);
- **your own files**: files the template does not have.

Given a later tag, it also lists the files a merge of it would conflict in
(`git merge-tree`: your commits only, nothing is written). It only reports;
it never fails.

## Merge a release

```bash
git fetch template --tags
git show v0.13.0:docs/releases/0.13.0.md   # its notes: what breaks, manual steps, migrations
pnpm template:check v0.13.0                # what you changed, and where the merge will conflict
git switch -c upgrade-v0.13.0
git merge v0.13.0
```

Then resolve, in this order: each step needs the one before it.

1. **What a command writes, either side.** `pnpm-lock.yaml`,
   `package.json` versions, `apps/api/env.example`, the typed client
   (`packages/api-client`), `apps/web/src/routeTree.gen.ts`, and the test
   fixtures written by commands (`apps/api/test/fixtures/generated-feature`,
   `apps/api/test/fixtures/drizzle`; no database keeps them): take the
   release's side (`git checkout --theirs <file>`, `git add`). They are
   written again in step 5. In `package.json`, keep your own lines (your
   scripts, your dependencies).
2. **A removed module's files.** One the release changed is "deleted by
   us": `git rm <file>`, it stays removed. A file the release changed among
   its kept tables (`apps/api/src/removed/<name>`) needs nothing: git follows
   the move and applies the change there. A file the release adds to a
   removed module lands in `apps/api/src/removed/<name>` ("CONFLICT (file
   location)", git takes the folder for moved): `git add` it when a kept file
   imports it, `git rm` it otherwise.
3. **Shared files and your edits.** `app.module.ts`,
   `src/module-graph.spec.ts`, `knip.jsonc`, `tools/ci/raw-sql.allow.json`,
   a web file with `capability:` blocks: the release's changes, without the
   dropped modules' lines. A template file you edited: both edits, by hand.
4. **`pnpm install`**, then `pnpm module:remove <name> --apply` again for
   each module you removed whose folder the merge brought back (a file it
   added outside conflicts, or one left by step 2): it removes it again,
   keeping its tables, and regenerates what it derived. When
   `packages/api-client/openapi.json` still holds conflict markers, it warns
   and finds the module's web pages by name only.
5. **Regenerate**: `pnpm --filter <workspace> remove <package>` for a
   dependency of a removed module the release's lockfile brought back
   (`pnpm knip` names it); the generated fixture and its migration
   ([adding-a-feature](adding-a-feature.md), "Examples"); `pnpm env:example`;
   `pnpm client:generate`; `pnpm build` (the route tree).

Your generated features may no longer compile when the records engine they
build on changed: the release's notes say what to change
([releases](releases/README.md)).

### Migrations

Each migration is a folder of its own (`apps/api/drizzle/<timestamp>_<name>`),
so git merges the release's without a conflict, and the migrator applies
every one the database has not seen, by name. Two things follow:

- **A release's migration must find its tables.** It may alter, index or drop
  a table of any module, a removed one included (v0.7.0 rebuilt an index of
  `report_schedules`, a table of `reports`). That is why `module:remove`
  keeps a module's tables ([removing-a-module](removing-a-module.md), "Its
  tables stay"): the migration applies to the empty table. Had the project
  dropped it (`--drop-tables`), the migration fails at deploy on the missing
  table, the run rolls back and the app does not start; drizzle-kit's
  `generate --fix-conflicts` would delete migrations the database already
  ran. Drop tables only in a project that takes no more releases.
- **Order differs between databases.** A fresh one (CI, the e2e tests) runs
  them all by name, the template's and yours interleaved by date; a deployed
  one runs only the new ones, after those it ran. Both work while your
  migrations touch only your own tables (your features and modules).

`pnpm --filter api exec drizzle-kit check` (CI runs it) says whether the
template's and yours touch the same table in ways that don't commute: that
happens only when the project changed a template table, an edit to resolve
by hand. The next `pnpm db:generate` builds on both.

Then prove it, and merge the branch:

```bash
pnpm install
pnpm --filter api exec drizzle-kit check
pnpm build && pnpm lint && pnpm test && pnpm test:e2e
git switch main && git merge upgrade-v0.2.0
```

One release at a time keeps each merge small: `v0.2.0`, then `v0.3.0`.

## A copy made by hand

A project copied without the template's history (a download, GitHub's "Use
this template") has nothing to merge against. Once, to connect it:

```bash
git remote add template https://github.com/lamberto15/nestjs-monorepo.git
git fetch template --tags
git merge --allow-unrelated-histories -s ours v0.1.0 -m "chore: connect the template's v0.1.0"
```

`-s ours` keeps every file as it is and records the release as merged, so
the next merge brings only what changed after it. Use the release the copy
was made from, and set `template.json` to it.

## For the template's maintainer: a release

```bash
# template.json: "version": "0.2.0"
# docs/releases/0.2.0.md: its notes (docs/releases/README.md)
git add docs/releases/0.2.0.md
git commit -am "chore(release): 0.2.0"
git push origin main
# wait: CI passes on that commit and publish.yml builds its image (sha-<commit>)
git tag v0.2.0
git push origin v0.2.0
```

Push the tag only once the commit's image exists: the tag's run of
`publish.yml` does not build one, it names the commit's image with the
version, and fails when there is none yet (`gh run rerun` it once the image
is published).

The tag runs `.github/workflows/release.yml`: it checks that CI passed on the
tagged commit, that the tag matches `template.json` and that
`docs/releases/<version>.md` exists, publishes `create-nestjs-monorepo` at
that version to npm (trusted publishing, with provenance) and makes the
release with those notes. `publish.yml` publishes the image for the same tag
([ci](ci.md)).
