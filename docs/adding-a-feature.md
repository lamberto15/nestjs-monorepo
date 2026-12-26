# Adding a feature

How to add a business record (invoices, tickets, customers) with the generator, and every option it takes. For a guided first run, see [build your first feature](first-feature.md).

A feature gets routes, permissions, a table, tests, web pages and the add-ons you choose. The API's part lives in `apps/api/src/features/<name>/` and takes one line in `src/app.module.ts`. The pages live in `apps/web/src`. The template ships no sample feature.

## Generate one

1. From the repository's root, give every option on the command line. One run writes the API's files and the web pages:

   ```bash
   pnpm feature:add invoices --fields "title:string,amount:money,dueOn:date?,status:enum(draft|sent|paid)" --addons tags,comments,sequences
   ```

2. Create the table's migration, run the test, and update the typed client the web pages use:

   ```bash
   pnpm --filter api db:generate --name invoices
   pnpm --filter api test:e2e src/features/invoices/invoices.e2e-spec.ts
   pnpm client:generate
   ```

   The test passes as generated.

3. Write your business logic where the generated files say "Business logic" ([below](#where-your-code-goes)).

**To be asked instead,** run this from `apps/api`. It asks for the fields, the add-ons, the recycle bin and the units:

```bash
./node_modules/.bin/nest g -c ./schematics/collection.json feature invoices
```

`nest g feature invoices` does the same there, and `nest g service` and the rest still work. Nest's CLI refuses the generator's flags. `nest g` and `pnpm feature:add` run from `apps/api` write the API's files only.

## Fields

`--fields` takes `name:type`, comma-separated. Names are camelCase. Add `?` to make a field optional.

| Type | Notes |
| --- | --- |
| `string`, `text` | Searchable |
| `markdown` | Text to the API. The web pages edit it as Markdown and render it |
| `int`, `decimal` | |
| `money` | The web form starts a new amount in the tenant's `money.currency` setting |
| `bool` | |
| `date` | Typed as `2026-01-31` or picked on a calendar |
| `datetime` | |
| `enum(a\|b)` | Two or more lowercase values |
| `json` | |
| `user` | A member of the tenant: `assigneeId:user?` |
| `ref(<feature>)` | Another feature's record: `customerId:ref(customers)?` |

**`user` fields** are always optional. They are stored as `user:<id>`, like the owner. The web pages pick and show the person by name. Exports write the name. Imports take the email or the name.

**`ref` fields** are always optional, and the name ends with `Id`. To make one required, see [below](#a-required-reference). The web pages pick the target by its title, searching as you type (`GET /v1/lists/{subject}/options`). The list, its filter and the detail page show that title. For a picker that depends on another field, pass `filter={{ productId }}`, and `disabled={!productId}` to grey it out until then ([lists](../apps/api/src/modules/lists/README.md)).

### Unique and numbered

| Suffix | Effect | On |
| --- | --- | --- |
| `!unique` | Unique per tenant | `string`, `int` |
| `!unique(<field>)` | Unique among records with the same value of `<field>` | `string`, `int` |
| `!numbered` | A naming series fills it when a create leaves it empty | one `string` field |

- **`!unique(<field>)`**: `code:string!unique(productId)` gives one code per product. Records with no product are not compared, so make the product required. That field becomes the record's parent: the record's title starts with the parent's, and files name the record by a path of keys (`ACME/STD`). Such a field is no import match key.
- **`!numbered`**: the field is optional and unique, without `?`. A value you type is kept. It adds the `sequences` add-on, and takes the place of that add-on's `number` column: `reference:string!numbered`.

### Sorting and refused names

The title (the first required `string`), numbers, dates and enums are `.sortable()`, each with its index. Take `.sortable()` off a field nobody sorts by, or add it to another.

The generator refuses a field named like something every record has (`id`, `tags`, `number`) or every list takes in its query (`count`, `sort`, `page`).

## Options

| Option | Default | Does |
| --- | --- | --- |
| `<name>` | required | Plural, kebab-case: `invoices`, `invoice-lines` |
| `--singular` | derived | For a name it can't derive (`children`: `child`) |
| `--fields` | required | [Fields](#fields) |
| `--addons` | none | Comma-separated, or `all` ([below](#add-ons)) |
| `--soft-delete` | on | A recycle bin. Off: `--soft-delete=false` |
| `--unit` | off | Records carry their creator's organizational unit, and unit leads read their units' records |
| `--unit fromRequest` | | As `--unit`, but a create may name a unit (`unitId`) the caller may create in |
| `--client-access` | off | API clients create, read, change and delete their own records |
| `--grants` | `standard` | `standard`: editors get their own, viewers all. `none`: no seed role, administrators grant it |
| `--idempotency` | the deployment's | `required`, `optional` or `off` for the create's `Idempotency-Key` |
| `--approvals` | `publish` | With the `approvals` add-on: the actions that need approval, camelCase (`publish,markPaid`) |
| `--embed-in` | | `<parentRefField>:<prefix>` ([a child table](#a-child-table)). Adds `data-transfer` |
| `[path]` | `src/features` | Another folder, given after the name |
| `--flat` | off | Files go in `path` itself, not `path/<name>` |
| `--skip-import` | off | No line in `app.module.ts` |

With `--unit fromRequest`, the web form asks for the unit when there is more than one.

The generator also refuses a name that the app's routes or pages already use (`people`, `health`, `comments`), a JavaScript keyword, and a file that exists.

## What it writes

In `apps/api/src/features/<items>/`, formatted with the repository's Prettier config:

- `<item>.record.ts`, `<items>.tables.ts`, `<item>.schemas.ts`, `<item>.list.ts`
- `<item>.permissions.ts`, `<item>.policy.ts`
- `<items>.service.ts`, `<items>.controller.ts`, `<items>.module.ts`
- `i18n/en.json` and `README.md`
- `<items>.e2e-spec.ts`: the routes and one check per add-on

It also adds the module to `src/app.module.ts`, as `nest g module` does.

The root's `pnpm feature:add` also writes the web pages:

| In `apps/web/src` | What |
| --- | --- |
| `features/<items>/` | Queries (`api.ts`), form, delete hook, nav entry, `record-form.tsx`, `record-link.ts`, test |
| `routes/_app/<items>/` | List, new, detail and edit pages |
| `locales/en/<items>.json` | Texts |

The app finds the nav entry and the texts by glob, so you edit nothing else. The list takes `?bulkRun=<id>`, which shows what a bulk run changed (its notification links there).

The pages wire these add-ons when you choose them, each with a test case:

| Add-on | In the pages |
| --- | --- |
| `bulk` | Checkboxes in the list: delete the ticked rows, or restore them in the recycle bin |
| `custom-fields` | The form's inputs, sent as `custom`, and the values on the detail page |
| `merge` | The form warns of likely duplicates of the title |
| `recents` | The detail page records the visit |
| `sequences` | A numbering picker on create when there is more than one series |

## Where your code goes

| Logic | Place |
| --- | --- |
| A check before a write on your routes | `<items>.service.ts` |
| A rule for every write | A `@RecordExtension()` provider of the feature ([records](../apps/api/src/modules/records/README.md), "Writing a feature") |
| Who may do what | The policy and permissions files |
| What an add-on asks of you | The add-on's file |

A bulk run, an import, a merge and an agent's tool do not go through the service. A rule that must hold there too is a hook.

### An action of its own

Say only some people may upgrade a customer. Declare the action, and give it to a seed role if you want (`customer.permissions.ts`):

```ts
export const CUSTOMER_PERMISSIONS = recordPermissions(CUSTOMER, customers, {
  actions: { upgrade: ['mine'] }, // the conditions a role may put on it
  seedRoles: [
    {
      key: 'editor',
      permissions: [
        { subject: 'Customer', action: 'upgrade', conditions: [{ key: 'mine' }] },
      ],
    },
  ],
});
```

Name it for the roles page, in `i18n/en.json` under `permissions.customer.actions`: `"upgrade": "Upgrade customers"`. Then the check (`customer.policy.ts`):

```ts
@Policy()
export class CustomerPolicy extends RecordPolicy {
  upgrade(user: Principal | null, row?: Record<string, unknown>) {
    return this.access.can(user, 'upgrade', this.record.subject, row);
  }
}
```

The service asks it on the locked row:

```ts
async upgrade(by: Principal, id: string) {
  await this.records.findOne(id, { visibleTo: by });
  const row = await this.records.update(by, id, { tier: 'pro' }, {
    check: (row) => this.authorization.authorize(CustomerPolicy, 'upgrade', by, row),
  });
  return this.presenter.one(by, row);
}
```

And the route:

```ts
@Post(':id/upgrade')
@HttpCode(HttpStatus.OK)
@Can.Anyone() // The service checks the record itself.
@ApiOperation({ summary: 'Upgrade a customer to the pro tier' })
@ApiOkResponse({ standardSchema: SCHEMAS.response })
@ApiNotFoundResponse()
upgrade(@CurrentUser() user: RequestPrincipal, @Param('id', ParseUUIDPipe) id: string) {
  return this.customers.upgrade(user, id);
}
```

Run `pnpm client:generate` after it.

## A child table

A feature with a `ref` to another feature is its child, like the lines of an invoice:

```bash
pnpm feature:add invoice-lines --fields "item:string,qty:int,price:money,invoiceId:ref(invoices)?"
```

The parent's page then gives you, with no code:

- **A table of children** in the Related tab, with every field of the child. Newest first, 10 a page, with Previous and Next. A wide table scrolls sideways. Its heading is the `label` in the child's `record-link.ts`. A child with no text field (a join record) is named by what it refers to.
- **Open all:** the child's own list narrowed to the parent (`/invoice-lines?invoiceId=<id>`), to search, sort, filter and export. A title opens the child's page.
- **Add, change and delete in place,** in a dialog with the parent filled in (the child's `record-form.tsx`). Each uses the child's own routes and permissions. The parent's page reloads after a save.

A parent with live children can't be deleted (409 `record_referenced`). The parent and its children are saved one at a time. A rule over an invoice and all its lines together is a check in the parent's service.

**A child added only through its parent** (a log, an activity, never changed or deleted):

1. Write its `record-form.tsx` by hand: its own `Form`, `useCanAdd` for who may add one, and no `useDelete`.
2. If whoever may read the parent may read it, set `readThrough: '<parent field>'` in its declaration.
3. Then its feature writes `GET /v1/<parents>/:id/<children>` (`limit`, `cursor`; returns `{ items, nextCursor }`). The table pages through that route, and "Open all" is not offered.

What the parent keeps of its latest child (a status, the last activity's date) is set by the parent's service in the same transaction.

**A hand-written feature** joins the Related tab by writing two files: see `apps/web/src/components/records/record-forms.ts` and `apps/web/src/features/watching/record-links.ts`.

**Parent and child in one CSV or Excel file:** generate the child with `--embed-in invoiceId:lines`. The child needs that `ref` field, and the parent needs `data-transfer`. The parent's exports, imports and templates then have `lines.*` columns ([data-transfer](../apps/api/src/modules/data-transfer/README.md#embedded-child-tables)).

### A required reference

A line should always have its invoice. Once both features exist:

1. In `<item>.record.ts`, take `.optional()` off the reference. Generate the migration.
2. In the web form (`<item>-form.tsx`), send the id as it is, without the `: null` for an empty one.
3. In `<items>.e2e-spec.ts`, boot the parent's module too, create a parent in `beforeAll`, and put its id in `sample()`. The parent's add-ons may need the modules and variables that its own spec sets: copy them.
4. In `<items>.test.tsx`, give the sample record an id instead of `null`.

A create without one is then a 400.

## Add-ons

`--addons` takes names from [record add-ons](modules.md#record-add-ons), or `all`. An unknown name lists the ones there are. Removing a module removes its add-on.

Each add-on is one `XModule.forRecord(DECLARATION)` in the feature module's imports. Its pieces go to `recordSchemas()` and `recordTable()`. Its routes are in its module's README.

Some add-ons write a file of their own for you to fill in, such as `<item>.approvals.ts`, `<item>.computed.ts`, `<item>.choices.ts` or `templates/<item>.html`.

| Add-on | Needs |
| --- | --- |
| `merge` | The recycle bin and a required `string` field |
| `choices` | An `enum` field (it uses the first) |

To write one of your own, see [records](../apps/api/src/modules/records/README.md), "Writing an add-on".

## Change or remove one

- **A field, the recycle bin or the units:** change `<item>.record.ts`, then run `pnpm --filter api db:generate`.
- **An add-on:** add or delete its line in the feature module, and its pieces in the schemas or table.
- **The whole feature:**

  ```bash
  pnpm module:remove features/invoices           # a dry run
  pnpm module:remove features/invoices --apply
  ```

  It deletes the folder, the line in `app.module.ts` and the web pages, then writes the client, the route tree and the migration `remove-invoices`. **The next deploy drops the tables with their data** ([removing a module](removing-a-module.md)).

## Examples

- `apps/api/test/fixtures/test-items`: the hand-written reference, with a logic extension (`test-item.logic.ts`) and an add-on of its own (`marks`). The add-ons' tests run on it.
- `apps/api/test/fixtures/generated-feature`: generated with every add-on, never edited by hand. `test/fixtures/generated-feature.spec.ts` checks that the generator, with the options in `generated-feature.options.json`, still writes these files.

After a change to the generator, write the fixture again. Delete its folder, then run from `apps/api`:

```bash
pnpm feature:add generated-items test/fixtures/generated-feature --flat --skip-import --unit --addons all --fields "title:string,body:text?,status:enum(draft|done),amount:money?,dueOn:date?,code:string!unique"
pnpm --filter api db:generate:fixtures
```

## Next

- [Records](records.md)
- [Record add-ons](modules.md#record-add-ons)
