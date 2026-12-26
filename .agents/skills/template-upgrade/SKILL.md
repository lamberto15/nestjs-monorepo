---
name: template-upgrade
description: Merge a newer release of the nestjs-monorepo template into a project made from it, resolve the conflicts and regenerate what is derived. Use when asked to upgrade, update or sync the template, to take a later release or a security fix from it, or to see what changed since the project's version.
---

# Upgrade to a later release

One release at a time: smaller merges, and each has its own notes.

1. **Where are we?** `template.json` has the project's release. The `template` remote has the later ones:

   ```bash
   git fetch template
   git tag --list 'template/v*' --sort=v:refname
   ```

   No `template` remote? See `docs/upgrading.md`, "A clone without the remote". No `template/v*` tag? The project is older than 0.24.0: the same page, "A project older than 0.24.0".
2. **Read the notes** of the next release. They say what breaks and what to do by hand:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/lamberto15/nestjs-monorepo/v0.25.0/docs/releases/0.25.0.md
   ```
3. **Preview the conflicts:** `pnpm template:check template/v0.25.0`.
4. **Merge on a branch,** from a clean tree:

   ```bash
   git switch -c upgrade-0.25.0
   git merge template/v0.25.0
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
