# Records

The records engine behind every feature. You declare a record once, and the engine derives its table, routes, permissions, recycle bin, audit and events.

## What it does

A feature declares its record in `<item>.record.ts`. It derives the table, schemas, list, permissions, policy, store and presenter from it, in its own files. It registers itself with `RecordsModule.forFeature()`; no central file lists features.

Every record gets this from the engine, in the write's transaction:

- **Audit:** `<item>.created|updated|deleted|restored` and `records.purged`. An update lists its changes field by field, with sensitive ones redacted.
- **Domain events:** `<item>.created|updated|deleted|restored` (`recordEvents(ITEM)`, core/outbox), with payload `{ subject, id, by, record }`.
  - They carry the engine's columns, the declared fields and what an add-on `shows`.
  - Another column on the table (a ciphertext, a blind index, an add-on's own state) stays out.
- **Unique values:** 409 `<item>_taken` for a value already taken, on create, update and restore.
- **Legal holds:** 409 `legal_hold` on a delete of a held record (iam/holds).
- **Relations:**
  - 422 `reference_not_found`: a reference to a record that is missing, in the bin or unreadable.
  - 409 `record_referenced`: deleting a record that live records refer to. Through a required reference, one in the recycle bin counts too. A reference with `.onDelete('keep')` never counts.
  - 409 `reference_deleted`: restoring a record whose reference is in the bin.
  - Optional references are emptied when their record is purged.
  - `?include=parent` adds `{ id, title }`, null when you may not read it.
  - `related` in `GET /v1/lists/{subject}` lists the records that point at this one.
- **Titles** (`RecordTitles`): a record is called by its first string field.
  - With a parent, the parent's title goes first. The parent is the reference one of its fields is `unique({ within })` (`recordParentField()`).
  - Two "Standard plan" products of two companies read "Acme · Standard plan" and "Globex · Standard plan". Their statuses read "Acme · Standard plan · Open".
  - Pickers, list cells, filter chips (`GET /v1/lists/{subject}/options`) and `?include=` show the same title.
  - A search matches the record's own title only. A parent you may not read is left out of the title.
- **Recycle bin:** `RecycleBinPurgeJob` (03:45 UTC, one instance) deletes for good what was deleted more than `recycleBinDays` ago.
  - It never purges a held record. `store.purge(ids)` locks and checks each one again, so a record restored or held meanwhile stays.

A response holds the engine's columns, the declared fields and what add-ons show, less the fields you may not read. `?include=can` adds `can.update|delete|restore`, outside the `ETag`. Another column on the table is never in a response, unless `recordSchemas()`'s `response` names it.

## Use it

Generate a feature, with the add-ons you want:

```bash
pnpm feature:add <name> --addons tags
```

The generator writes the files below ([adding a feature](../../../../../docs/adding-a-feature.md)). The reference is `apps/api/test/fixtures/test-items`, which has the same files in the same order.

## Writing a feature

1. **`<item>.record.ts`**: `defineRecord({ subject, path, noun, table, softDelete, recycleBinDays, unit, clientAccess, grants, idempotency, apiTag, views, readThrough, fields })`.
   - **`unit: true`:** records carry their creator's organizational unit, when the creator is in exactly one. An API client limited to a unit gives its unit.
   - **`unit: 'fromRequest'`:** the same, unless the create's body names a unit (`unitId`). It must be the tenant's and one you may create in.
     - `create` then takes the unit conditions: `inMyUnits` on a role's create means only in your own units.
     - Else 422 `unit_not_found`. It is the same for a missing unit, another tenant's and a refused one.
     - A create that names none also gets it, if you may not create in the unit it would get, or it would get none.
   - **A condition on `create`** that the feature adds, without `'fromRequest'`, is asked of the new record the same way (403 `forbidden`).
   - **Fields** come from `field.*` ([modules/fields](../fields/README.md)):
     - `.searchable()`: searched by `?q=`.
     - `.sortable()`: `?sort=` may order by it, with an index. Nothing else sorts.
     - `.unique()`, `.optional()`.
     - `.readOnly()`: set by the service only. A body's value is dropped, as unknown keys are.
   - **A reference:** `parentId: field.ref((): Referenced => recordTableOf(ITEM)).optional()`. Add `.onDelete('keep')` to an optional one that stays while its record is in the bin.
   - **`readThrough: 'accountId'`:** a child read through its parent, such as a log of activities on an account.
     - It is for a child that whoever may read the parent may read: its route must check the parent.
     - The feature writes its route under the parent's: `GET /v1/<parents>/:id/<path>` (`limit`, `cursor`; `{ items, nextCursor }`, newest first).
     - The parent's related panel lists it there, with its columns. The app does not start without that route (example: `test/fixtures/notes`).
2. **`<item>s.tables.ts`**: `export const items = recordTable(ITEM, { columns: numberColumns(), extras: numberIndex(ITEM) })`. The table gets:
   - `id`, `ownerId`, `unitId` (with `unit`), the fields and the add-ons' `columns`;
   - timestamps, `deletedAt`/`deletedBy` (with `softDelete`), the search vector (with searchable fields);
   - the tenant wall, and an index per sort (the dates, each `.sortable()` field). `extras` adds indexes.
3. **`<item>.schemas.ts`**: `recordSchemas(ITEM, { body: NUMBER_BODY, response: NUMBER_RESPONSE })` gives create, update (partial) and response.
   - `body` and `response` are what the add-ons read from the bodies and show. Spread their exported shapes together.
   - The response is enforced (core/http): an add-on key missing from it is dropped.
   - Each field is optional in it, since field-level permissions leave a hidden one out.
4. **`<item>.list.ts`**: `recordList(ITEM, items)` gives:
   - every field's filters (a reference: `?parentId=`) and the `.sortable()` fields' sorts;
   - `q` and the `rank` sort;
   - `ownerId`, `unitId`, `createdAt` and `updatedAt` (both dates sort, each with its index);
   - `fields=` and `deleted=true`.

   A timeline view's start must be sortable.
5. **`<item>.permissions.ts`**: `recordPermissions(ITEM, items, { fields })` gives:
   - read, create, update, delete and restore;
   - the conditions `mine` and the units';
   - the API clients' own records (`clientAccess: 'own'`);
   - the seed roles' grants (editor: their own; unit-lead: their units'; viewer: all).
6. **`<item>.policy.ts`**: `@Policy() export class ItemPolicy extends RecordPolicy {}`.
   - An ability of the feature's own goes here. Its routes, bulk, merge, automations and recurring creates ask it.
   - Lists filter in SQL by the permissions alone, so an overridden `read` does not narrow a list.
7. **`<item>s.service.ts`**: business logic and the checks around the store.
   - Inject `RecordStore<Item>`, the feature's repository (no repository file of its own), with `AccessService`, `AuthorizationService` and `RecordPresenter`.
   - The store's calls: `create(owner, values, { input: dto })`, `findOne`, `findPage`, `update(by, id, changes, { check, input: dto })`, `delete(by, id, { check })`.
   - On a create, call `assertWritableFields`.
   - Before a change, call `findOne(id, { visibleTo })`: a 404 for a record the caller may not read.
   - `{ forUpdate: true }` on `findOne` also locks the row until the transaction ends. Outside a transaction it throws, so use `@Transactional()`.
   - In `check`, on the locked row, run the policy, `assertWritableFields` and `assertUnchanged` (`If-Match`, 412).
   - Return what the route answers (`presenter.one`/`page`).
   - `input` is the validated body: the add-ons' hooks read their keys from it.

   Logic that must hold for every write (a derived read-only column) does not go here. Bulk, imports, automations, a restored revision and a recurring create write through the store, not the service. Put it in the feature's own `@RecordExtension()` provider, listed in the feature module's providers. Its `creating` and `updating` return the columns. The fixture's `test-item.logic.ts` counts `words` this way.
8. **`<item>s.controller.ts`**: HTTP only, one service call per route.
   - POST: `@Can(Policy,'create')` and `@RecordIdempotent`.
   - GET list (`IncludePipe`) and GET one.
   - PATCH and DELETE: `@Can.Anyone()`, since the service checks the record. Pass `If-Match` to it.
   - `@Etag()` on every read.
9. **`<item>s.module.ts`**:

   ```ts
   imports: [
     AccessModule.forFeature(ITEM_PERMISSIONS),
     RecordsModule.forFeature(ITEM, { table: items, list: ITEM_LIST, schemas: ITEM_SCHEMAS, policy: ItemPolicy }),
     TagsModule.forRecord(ITEM), // each add-on: one import
   ],
   controllers: [ItemsController],
   providers: [ItemsService, ItemPolicy],
   ```

   `forFeature` provides:

   - the store, the presenter, `IncludePipe` and the declaration as `RECORD`;
   - `POST /v1/<path>/{id}/restore` (with `softDelete`);
   - the access explanation's record finder;
   - the registration that lists, search and add-ons read.

   `quota: { label, default? }` limits the live records per tenant (modules/quotas, 422 `quota_exceeded`). Without it there is no limit.

## Writing an add-on

An add-on is a Nest module with a `forRecord(DECL)` dynamic module. A feature opts in by importing it. The import is the only switch: a list of capability names in the declaration would be a second one.

The declaration stays the single source. The add-on reads the record's subject, path, table and policy from it and from `Records`. Columns and body and response schemas must exist before Nest starts. So the add-on exports them, and the feature passes them to `recordTable()` and `recordSchemas()`.

The contract:

- **Routes** under `/v1/<path>/:id/<addon>`: `@RecordController(record, ':id/<addon>', '<Suffix>')`.
  - It sets the tag, the security schemes and the name `<Subject><Suffix>Controller`. Two of one name fail the app's start.
  - Each handler is `@Can.Anyone()`.
  - Then call `records.of(subject).store.findOne(id, { visibleTo: user })` (a 404).
  - Then call `authorization.authorize(feature.policy, '<action>', user, row)` (a 403).
- **A list that points at records** (favorites, recents): `records.visible(user, refs)` gives those the caller may read, in one query per subject. Don't call `findOne` for each.
- **Hooks**, on one provider marked `@RecordExtension()` implementing `RecordHooks`.
  - All run in the write's transaction. Query through `@InjectTransaction()`; throwing refuses the write and rolls it back.
  - `input` is the request's validated body.
  - Hooks run one after another, in the order Nest discovers them: the feature module's imports (its own providers among them). A later `creating`/`updating` sees what earlier ones returned.
  - A column has one add-on. Two hooks returning the same column in a write fail it, with an Error naming both.

  | Hook | When, and what it does |
  | ---- | ---------------------- |
  | `creating({ values, owner, by, input })` | Before the insert. Returns column values to merge, or nothing. |
  | `updating({ before, changes, by, input })` | Before the update. Returns column values to merge, or nothing. |
  | `created`, `updated` | After the row is written. |
  | `deleting` | Before a delete. A refusal is a 409. |
  | `deleted`, `restored` | After. |
  | `filesChanging({ row, by })` | Before a person changes the record's files (`store.filesChanging()`: modules/attachments, and a merge that takes no value). Runs once the `updating` hooks let it through, as they would an empty update. |
  | `purged({ ids })` | Before records go for good: a delete without bin, the bin's purge, a retention rule. Never use `@RecordPurge()` yourself. |
  | `merged({ from, to, by })` | In a merge's transaction (modules/merge calls `store.merged()` after the survivor's update). Move what the add-on keeps about the duplicate `from` to the survivor `to`. |

- **Merge choices:** values a person chooses between are named by `mergeFields()`, as `{ name: 'custom.vat', label }`.
  - They are shown under `custom` and set by an update's `input.custom` (null for none, unless `required`).
  - The merge takes the chosen ones by that update.
- **Columns** on the record's table: export `numberColumns = () => ({ number: text('number') })`, and their indexes as `extras` (`numberIndex(ITEM)`, what the add-on's filters and sorts read). The feature writes `recordTable(ITEM, { columns: numberColumns(), extras: numberIndex(ITEM) })`.
- **Body keys:** export `NUMBER_BODY = { namingSeriesId: z.uuid() }`. The feature writes `recordSchemas(ITEM, { body: NUMBER_BODY })` (each key optional, on create and update). Hooks read `input.namingSeriesId`.
- **Presenter:**
  - `shows` names the keys `fields=` may pick.
  - `present(principal, views)` adds them, with one query for a page, before field-level redaction.
  - Export the response shape for `recordSchemas(ITEM, { response })`.
  - `views` hold every column of the row. A column that neither names is left out afterwards.
- **`include=`:** `include: { name, values(principal, ids) }`, outside the `ETag`.
- **List:**
  - `filters(table)` returns FilterFields (`?tag=`), merged into the list at startup.
  - `listFields(principal)` returns `{ fields, select? }` (the tenant's `custom.<key>`). It is asked on each list query (`presenter.query`) and list description, and merged into the list for that request (`registration.listFor(principal)`).
  - `capability` names it in `capabilities.<name>` of `GET /v1/lists/{subject}`.
  - `available()` is a deployment switch.
  - `describe(principal)` adds top-level keys (`attachmentLimits`).
- **Domain events:** `@OnDomainEvent(recordEvents(record).created, { consumer })`, delivered after the commit.
- **The ETag rule:** what an add-on shows (`present`) changes only in a write: the record's, through its hooks, or the add-on's own route. Never in a subscriber or a job. Anything else goes through `include=`.

Which hook each kind of add-on uses:

| Add-on                                | Hooks                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| sequences, numbering                  | `creating` returns `{ number }` (a column)                                                    |
| computed fields                       | `present` computes them on each read (not stored), `shows`                                    |
| custom fields                         | `created`, `updating` validate `input.custom` and store it; `present`, `listFields`, `mergeFields`, `purged` |
| approvals                             | `updating` (and `deleting`) throw while one is pending                                        |
| acknowledgments                       | `updated`, `filesChanging` make a new version; `purged`                                       |
| tags                                  | routes, `present`, `filters`, `purged`, `merged`                                              |
| comments, attachments, favorites, documents | routes, `purged`, `merged`; files and documents also `describe`                         |
| notifications (watchers)              | `created`, `updated`, `purged`, `merged`                                                      |
| revisions                             | `created`, `updated`, `restored` write a snapshot; `purged`                                   |
| webhooks, automations, notifications  | `@OnDomainEvent` on `recordEvents()`                                                          |

A complete add-on, shortened from the fixture's proof (`test/fixtures/test-items/marks`):

```ts
// src/modules/marks/marks.module.ts (MarksService and the schemas are yours)
import { CurrentUser } from '@nestjs/authentication';
import { AuthorizationService, Can } from '@nestjs/authorization';
import { Body, ConflictException, type DynamicModule, Injectable, Module, Param, ParseUUIDPipe, Put, type Type } from '@nestjs/common';
import { inArray } from 'drizzle-orm';
import type { FilterField } from '../../core/http/list-query.js';
import { OnDomainEvent } from '../../core/outbox/events.js';
import type { Principal } from '../../iam/auth/principal.js';
import type { RecordDeclaration, RecordRow, RecordTable } from '../records/record.js';
import { InjectRecord, RECORD, RecordController, RecordExtension, type RecordChange, type RecordHooks } from '../records/record-extension.js';
import { type RecordEventPayload, recordEvents } from '../records/record.events.js';
import { RecordsModule } from '../records/records.module.js';
import { Records } from '../records/records.service.js';

@RecordExtension()
@Injectable()
export class MarksExtension implements RecordHooks {
  readonly shows = ['marks'];
  readonly capability = 'marks';
  readonly include = {
    name: 'marked',
    values: async (_p: Principal, ids: string[]) =>
      new Map(
        [...(await this.marks.of(this.record.subject, ids))].map(([id, m]) => [
          id,
          m.length > 0,
        ]),
      ),
  };

  constructor(
    @InjectRecord() readonly record: RecordDeclaration,
    private readonly marks: MarksService, // @InjectTransaction() inside
  ) {}

  async present(_p: Principal, views: Record<string, unknown>[]) {
    const marks = await this.marks.of(
      this.record.subject,
      views.map((v) => v.id as string),
    );
    return views.map((v) => ({ ...v, marks: marks.get(v.id as string) ?? [] }));
  }

  filters(table: RecordTable): Record<string, FilterField> {
    return {
      mark: {
        column: table.id,
        type: 'string',
        ops: ['eq'],
        conditions: {
          eq: (value) =>
            inArray(
              table.id,
              this.marks.idsWith(this.record.subject, String(value)),
            ),
        },
      },
    };
  }

  // Before the insert: a column of its own (markColumns()), from a body key (MARKS_BODY).
  async creating({ input }: { input: Record<string, unknown> }) {
    return { lastMark: (input.marks as string[] | undefined)?.at(-1) ?? null };
  }

  async created({ row, input }: RecordChange) {
    if (input.marks)
      await this.marks.set(
        this.record.subject,
        row.id,
        input.marks as string[],
      );
  }

  // Before the update, on the locked row: a refusal, or the body's marks.
  async updating({ before, input }: { before: RecordRow; input: Record<string, unknown> }) {
    if (
      (await this.marks.of(this.record.subject, [before.id]))
        .get(before.id)
        ?.includes('frozen')
    ) {
      throw new ConflictException({
        code: 'record_frozen',
        message: 'Remove its "frozen" mark first.',
      });
    }
    const marks = input.marks as string[] | undefined;
    if (!marks) return;
    await this.marks.set(this.record.subject, before.id, marks);
    return { lastMark: marks.at(-1) ?? null };
  }

  async deleting({ row }: RecordChange) {
    if (
      (await this.marks.of(this.record.subject, [row.id]))
        .get(row.id)
        ?.includes('locked')
    ) {
      throw new ConflictException({
        code: 'record_locked',
        message: 'Remove its "locked" mark first.',
      });
    }
  }

  async purged({ ids }: { ids: readonly string[] }) {
    await this.marks.forget(this.record.subject, ids);
  }

  async describe() {
    return { markLimit: 10 };
  }
}

@Module({})
export class MarksModule {
  static forRecord(record: RecordDeclaration): DynamicModule {
    @RecordController(record, ':id/marks', 'Marks')
    class MarksRoutes {
      constructor(
        private readonly records: Records,
        private readonly marks: MarksService,
        private readonly authorization: AuthorizationService,
      ) {}

      @Put()
      @Can.Anyone() // Checked below: changing the record.
      async set(
        @CurrentUser() user: Principal,
        @Param('id', ParseUUIDPipe) id: string,
        @Body({ schema: setMarksSchema }) body: { marks: string[] },
      ) {
        const { store, feature } = this.records.of(record.subject);
        const row = await store.findOne(id, { visibleTo: user });
        await this.authorization.authorize(
          feature.policy as unknown as Type<{ update(...args: unknown[]): boolean }>,
          'update',
          user,
          row,
        );
        return { items: await this.marks.set(record.subject, id, body.marks) };
      }
    }

    @Injectable()
    class Seen {
      constructor(private readonly marks: MarksService) {}
      // After the commit: its own table, not what the record shows (the ETag rule).
      @OnDomainEvent(recordEvents(record).created, {
        consumer: `marks-${record.path}`,
      })
      async created({ subject, id }: RecordEventPayload) {
        await this.marks.seen(subject, id);
      }
    }

    Object.defineProperty(Seen, 'name', { value: `${record.subject}Seen` });

    return {
      module: MarksModule,
      imports: [RecordsModule],
      controllers: [MarksRoutes],
      providers: [
        { provide: RECORD, useValue: record },
        MarksService,
        MarksExtension,
        Seen,
      ],
    };
  }
}
```

Classes declared inside `forRecord()` are one per record. Name each one that no decorator names (`Object.defineProperty(cls, 'name', …)`).

## Testing an add-on

Test on the fixture's test items (`test/fixtures/test-items`). Do not make record tables of your own, and do not edit the fixture. `testItemsModule({ imports, response, body, quota })` builds the test items' module with your add-on. `test/records.ts` has the rest.

```ts
import type { NestNodeApplication } from '@nestjs/platform-node';
import { bootModules } from '../../../test/boot.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { createTestItem, recordsTenant, testItemModules } from '../../../test/records.js';
import { TagsModule } from './tags.module.js';
import { TAGS_RESPONSE } from './tags.schemas.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
});
let app: NestNodeApplication;
let team: Awaited<ReturnType<typeof recordsTenant>>; // admin, editor, other, viewer, nobody
beforeAll(async () => {
  app = await bootModules(
    ...testItemModules(),
    testItemsModule({
      imports: [TagsModule.forRecord(TEST_ITEM)],
      response: TAGS_RESPONSE,
    }),
  );
  team = await recordsTenant(app);
});
it('tags a record', async () => {
  const item = await createTestItem(app, team.editor.headers, {
    title: 'Tagged',
  });
  // … PUT /v1/test-items/{id}/tags, then GET it as team.viewer …
});
```

- `testItemModules()`: the access, idempotency, outbox, lists and search modules.
- `recordsTenant(app)`: a tenant and its members `admin`, `editor`, `other` (an editor; each has their own records), `viewer` (reads all) and `nobody`.
- `unitWithLead(app, team)`: `{ unitId, worker, lead }`, an editor in a unit and its `unit-lead`.
- `createTestItem(app, headers, body?)`: a record of the caller's (201, or it throws).
- Test items have these fields:
  - `title` (searchable) and `body` (searchable, a field-level grant);
  - `publishedAt`, `code` (unique) and `status` (`draft|done`);
  - `words` (read-only);
  - `parentId` and `linkedId` (references to test items).
- They have a recycle bin and units (`unit: 'fromRequest'`: a create may name its unit).
- The marks add-on's `lastMark` column is on the table. A column your add-on needs that the table lacks is a change to the fixture: ask for it.
- The recycle bin's purge: set `deletedAt` in the past, then `app.get(RecycleBinPurgeJob).run()`.

## Routes

The module serves one route itself. A feature writes the others (step 8).

| Route | Who | Does |
| ----- | --- | ---- |
| `POST /v1/<path>/{id}/restore` | The policy's `restore` | Restores a record from the recycle bin (with `softDelete`). 404 when you may not see it in the bin, 403 when the policy refuses, 409 `<item>_taken` or `reference_deleted`, 422 `quota_exceeded`. |

## Settings

| Variable | Default | Does |
| -------- | ------- | ---- |
| `SOFT_DELETE_RETENTION_DAYS` | `30` | Days a record stays in its recycle bin before it is purged. A declaration's `recycleBinDays` wins. |

## What a search costs

A text search (`?q=`, `GET /v1/search`, the text of files) goes by an index:
a record with `.searchable()` fields has a GIN index on its tenant and its
words (`searchIndex()`), read through a function of its own past row-level
security ([core/tenancy](../../core/tenancy/README.md#word-searches)). Up to
5,000 matches are taken from it and read by id; of more, the list stops at a
page of them, walked in its own order. In a tenant of two million records a
word that none or a few have took under 1 ms to find, one that 4,000 have
16 ms, the worst (one in fifty) 80 ms. The list's count and the ranking stop at
1,000 matches.

What still reads all the tenant's rows, never another tenant's (0.2 s for
100,000 records, 1 to 3 s for a million): a filter on a custom field, what is
typed in a record's picker, a search in the recycle bin, a search of excluded
words alone (`-legacy`), and a very common word with another filter that few
of its records pass. Under row-level security PostgreSQL seeks an index only by
operators that can't leak a hidden row's value ("leakproof"), and `@@`,
`@>`, `?` and `ILIKE` are not, so an index of your own on them serves no query
of the app.

An ascending sort of a field with few different values (`?sort=status`) reads
every record with the first of them: 0.4 s for a million.

## Limits

- The list's count and the ranking stop at 1,000 matches. `?sort=rank` on a `q` that matches more is a 400 `search_too_broad`.
- A field may not be named `id`, `tenantId`, `ownerId`, `unitId`, `createdAt`, `updatedAt`, `deletedAt`, `deletedBy`, `search` or `can`.
- An overridden policy `read` does not narrow a list (step 6).
- The engine knows no add-on. The one exception is the stock quota (`forFeature({ quota })`), which the store checks on create and restore, under the quota's lock.

## Remove it

`pnpm module:remove records` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). It refuses while anything uses the engine: your features and most add-ons. It lists them in the order to remove them.
