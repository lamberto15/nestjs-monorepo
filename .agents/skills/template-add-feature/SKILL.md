---
name: template-add-feature
description: Add a business record (customers, invoices, tickets) to a project made from nestjs-monorepo, with its table, API, permissions, web pages and tests, using pnpm feature:add. Use when asked for a new entity, resource, CRUD, list page or feature, or to add a field, an add-on (tags, comments, attachments, approvals, imports) or a business rule to one.
---

# Add a feature

The generator writes the record. You write only its business rules. Never hand-write what it generates.

1. **Read** `docs/adding-a-feature.md` for the field types, options and add-ons. An unknown `--addons` name lists the real ones.
2. **Generate**, from the repository's root:

   ```bash
   pnpm feature:add customers --fields "name:string,email:string?,tier:enum(free|pro)" --addons tags,comments
   ```

   `?` makes a field optional. Another record is `customerId:ref(customers)`.
3. **Migrate and regenerate:**

   ```bash
   pnpm --filter api db:generate --name customers
   pnpm client:generate
   ```

   Read the new `migration.sql`. Never edit a migration that is merged.
4. **Add the rules** where they belong:
   - it must hold on every write (imports, bulk changes and automations included): a `@RecordExtension()` provider in the feature's folder. Example: `docs/first-feature.md`, step 6;
   - it checks one route: the service, at "Business logic";
   - it is about who may act: `<item>.permissions.ts` or `<item>.policy.ts`.
5. **Prove it.** Add a case to the feature's `*.e2e-spec.ts` for each rule, then run:

   ```bash
   pnpm --filter api test:e2e src/features/customers/customers.e2e-spec.ts
   pnpm --filter @nestjs-monorepo/web test src/features/customers
   pnpm lint && pnpm typecheck
   ```

   The end-to-end tests need `pnpm services:up`.

**A changed field:** edit `<item>.record.ts`, then repeat steps 3 and 5. The web pages are not generated again: change the form, the list and the texts by hand.

**Tell the developer to restart `pnpm dev`:** new texts and migrations are read at start.

Don't edit `core`, `iam` or a shipped module for a feature's sake: use the skill `template-extend-module`.
