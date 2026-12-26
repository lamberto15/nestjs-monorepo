# Build your first feature

In this tutorial you add customers to the app: a table, an API, web pages and permissions, then a business rule of your own with its test. It assumes the [quickstart](quickstart.md).

Stop `pnpm dev` first (Ctrl+C). Keep PostgreSQL and Redis running.

## 1. Generate it

```bash
pnpm feature:add customers \
  --fields "name:string,email:string?,tier:enum(free|pro|enterprise),notes:text?" \
  --addons tags,comments
```

A `?` makes a field optional. `tags` and `comments` are add-ons: modules a record opts into.

You now have:

- `apps/api/src/features/customers/`: the API, with its tests;
- `apps/web/src/features/customers/` and `apps/web/src/routes/_app/customers/`: the pages, with their tests;
- one new line in `apps/api/src/app.module.ts`.

## 2. Create the table

```bash
pnpm --filter api db:generate --name customers
```

It writes a migration in `apps/api/drizzle/`. Open its `migration.sql`: the table comes with the policies that keep each tenant's customers apart. The API applies it at its next start.

## 3. Update the typed client

```bash
pnpm client:generate
```

The web pages call the API through this client, so TypeScript now knows the new routes.

## 4. Run the tests

```bash
pnpm --filter api test:e2e src/features/customers/customers.e2e-spec.ts
pnpm --filter @nestjs-monorepo/web test src/features/customers
```

Both pass as generated. The first runs against a real PostgreSQL, in a copy of the database made for the test.

## 5. Use it

```bash
pnpm dev
```

Sign in as Noah and open **Customers**. Add a few:

![The customers list](images/customers.webp)

Open one to tag it and comment on it:

![A customer, with tags and comments](images/customer.webp)

Search, filters, sorting, saved views and the recycle bin work already. So do the permissions: open **Roles & permissions** and find Customers.

## 6. Add a rule of your own

An enterprise customer must have an email address. A rule that must hold on every write, whoever makes it, is a `@RecordExtension()`. Create `apps/api/src/features/customers/customer.rules.ts`:

```ts
import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { RecordDeclaration } from '../../modules/records/record.js';
import {
  InjectRecord,
  RecordExtension,
  type RecordHooks,
  type RecordValues,
} from '../../modules/records/record-extension.js';

/** Enterprise customers have an email, whoever writes them. */
@RecordExtension()
@Injectable()
export class CustomerRules implements RecordHooks {
  constructor(@InjectRecord() readonly record: RecordDeclaration) {}

  async creating({ values }: { values: RecordValues }) {
    check(values);
  }

  async updating({
    before,
    changes,
  }: {
    before: RecordValues;
    changes: RecordValues;
  }) {
    check({ ...before, ...changes });
  }
}

function check(customer: RecordValues) {
  if (customer.tier === 'enterprise' && !customer.email) {
    throw new UnprocessableEntityException({
      code: 'customer_email_required',
      message: 'An enterprise customer needs an email address.',
      field: 'email',
    });
  }
}
```

In `customers.module.ts`, import it and add it to the providers:

```ts
providers: [CustomersService, CustomerPolicy, CustomerRules],
```

`pnpm dev` reloads. Create an enterprise customer without an email:

![The rule's message on the form](images/customer-rule.webp)

An import, a bulk change or an automation is refused the same way, because each writes through the same store.

## 7. Test the rule

At the end of the `describe` block in `customers.e2e-spec.ts`:

```ts
it('refuses an enterprise customer without an email (422)', async () => {
  const refused = await call('POST', '/v1/customers', team.editor.headers, {
    name: 'Acme',
    tier: 'enterprise',
  });
  expect(refused.statusCode, refused.body).toBe(422);
  expect(refused.json().code).toBe('customer_email_required');
});
```

```bash
pnpm --filter api test:e2e src/features/customers/customers.e2e-spec.ts
```

## 8. Commit

```bash
git add -A
git commit -m "feat(customers): add customers"
```

A git hook formats and lints what you staged, and checks that the message is a [Conventional Commit](https://www.conventionalcommits.org).

## What you learned

- One command writes a whole record, and it is your code from then on.
- A field changes in `customer.record.ts`, followed by `pnpm --filter api db:generate` and `pnpm client:generate`.
- A rule for every write is a hook. A check of one route goes in the service, where the file says "Business logic".

Next: every option of the generator in [adding a feature](adding-a-feature.md), and what the engine does for you in [records](records.md).
