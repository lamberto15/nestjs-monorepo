---
name: template-extend-module
description: Change or add behaviour of a shipped module (core, iam, modules) in a project made from nestjs-monorepo without editing its files, through environment variables, settings, record hooks, domain events and discovery decorators. Use before editing any file under apps/api/src/core, apps/api/src/iam or apps/api/src/modules, or when asked for a new setting, permission, notification, webhook event, scheduled job or module.
---

# Extend a module

An edit of a template file is a conflict on every later upgrade. Look for the extension point first.

1. **Read** the module's `README.md` (`apps/api/src/<level>/<name>/README.md`): its settings, "Use it", and limits.
2. **Pick the way in** from the table in `docs/extending.md`:
   - a value: an environment variable, or a setting (`SettingsModule.forFeature()`);
   - a record's write: a `@RecordExtension()` hook;
   - after something happened: `@OnDomainEvent()`;
   - a part of what a module shows: its decorator, listed there with the file that defines the contract.
3. **Put the code in your own folder:** `apps/api/src/features/<name>`, or a new `apps/api/src/modules/<name>`:

   ```bash
   cd apps/api && ./node_modules/.bin/nest g module modules/loyalty
   ```

   Imports go one way: core ← iam ← modules ← features.
4. **Register it** in your own module's imports or providers. No file of the template needs a line, except `app.module.ts` for a new module.
5. **After a change of** a `*.config.ts`: `pnpm env:example`. A `*.tables.ts`: `pnpm --filter api db:generate --name <what>`. A route: `pnpm client:generate`.
6. **Prove it:** a test beside your code, then `pnpm lint && pnpm typecheck && pnpm --filter api test src/module-graph.spec.ts`.

**When nothing fits:** make the smallest edit, say why in its commit, and tell the developer which extension point is missing, so they can ask the template for it. `pnpm template:check` lists the edits.
