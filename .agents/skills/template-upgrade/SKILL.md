---
name: template-upgrade
description: Merge a newer release of the nestjs-monorepo template into a project made from it, resolve the conflicts and regenerate what is derived. Use when asked to upgrade, update or sync the template, to take a later release or a security fix from it, or to see what changed since the project's version.
---

# Upgrade to a later release

One release at a time: smaller merges, and each has its own notes.

1. **Where are we?** `template.json` has the project's release. The `template` remote has the later ones:

   ```bash
   git fetch template --tags
   git tag --list 'v*' --sort=v:refname
   ```

   No `template` remote? See `docs/upgrading.md`, "A copy made by hand".
2. **Read the notes** of the next release: `git show v0.13.0:docs/releases/0.13.0.md`. They say what breaks and what to do by hand.
3. **Preview the conflicts:** `pnpm template:check v0.13.0`.
4. **Merge on a branch,** from a clean tree:

   ```bash
   git switch -c upgrade-v0.13.0
   git merge v0.13.0
   ```

5. **Resolve in this order** (`docs/upgrading.md`, "Merge a release", has each case):
   1. files a command writes (the lockfile, `env.example`, the typed client, the route tree): take the release's side;
   2. files of modules this project removed: they stay removed;
   3. shared files and the project's own edits: both sides, by hand;
   4. `pnpm install`, then `pnpm module:remove <name> --apply` again for each module the merge brought back;
   5. regenerate: `pnpm env:example`, `pnpm client:generate`, `pnpm build`.
6. **Prove it:**

   ```bash
   pnpm --filter api exec drizzle-kit check
   pnpm build && pnpm lint && pnpm typecheck && pnpm test && pnpm test:e2e
   ```

7. **Report** what conflicted, how you resolved it, and every manual step the notes ask of a deployment. The developer merges the branch.

Never edit or delete a migration to make a merge pass. Never drop a table for it.
