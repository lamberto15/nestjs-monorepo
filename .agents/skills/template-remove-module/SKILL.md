---
name: template-remove-module
description: Remove a shipped module or a feature from a project made from nestjs-monorepo with pnpm module:remove, web pages, settings and dependencies included. Use when asked to drop, delete, disable or trim a capability such as forms, AI, webhooks or SSO, or to slim the project down.
---

# Remove a module

Never delete a module's folder by hand: the command also takes its web pages, texts, settings, packages and links.

1. **See what can go:**

   ```bash
   pnpm module:list
   ```

   `core` is never removed. A module that others use goes after them.
2. **Start from a clean tree** (`git status`), and dry-run:

   ```bash
   pnpm module:remove forms
   ```

   Read all of it. When it refuses, it names each place that uses the module and what to do there. Do that, then run it again. The module's README, "Remove it", has the order.
3. **Apply:**

   ```bash
   pnpm module:remove forms --apply
   ```

4. **Rewrite the sentences** it lists in the docs, then check:

   ```bash
   pnpm build && pnpm lint && pnpm typecheck && pnpm test && pnpm knip
   pnpm test:e2e
   ```

5. **Commit** the removal with what it regenerated, as one commit.

**Data.** A shipped module's tables and rows stay, so later releases still merge. `--drop-tables` deletes them for good, and so does removing a feature of your own (`features/<name>`). Ask the developer before either.

Details: `docs/removing-a-module.md`.
