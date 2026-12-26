import { randomUUID } from 'node:crypto';
import { InjectTransaction } from '@nestjs-cls/transactional';
import { type DynamicModule, Injectable, Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, eq } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { testRecordMarks } from '../../../test/fixtures/test-items/marks/marks.tables.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import { captured, indexConditions } from '../../../test/query-plans.js';
import {
  createTestItem,
  type Headers,
  manyTestItems,
  type Member,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import type { Database } from '../../core/database/database.js';
import { defineEvent, OnDomainEvent } from '../../core/outbox/events.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import {
  definePermissions,
  type PermissionInput,
} from '../../iam/access/permissions.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { member, tenantWithAdmin } from '../../../test/access.js';
import type { RecordDeclaration, RecordRow } from '../records/record.js';
import {
  InjectRecord,
  RECORD,
  RecordExtension,
  type RecordHooks,
} from '../records/record-extension.js';
import { RecordsModule } from '../records/records.module.js';
import type { RecordMergedPayload } from './merge.events.js';
import { MergeModule } from './merge.module.js';
import type { MergePreview } from './merge.schemas.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
  process.env.REDIS_PREFIX = `test-merge-${process.pid}:`;
});

/**
 * What an add-on that keeps rows about a record does to take part in a
 * merge: it subscribes to `<item>.merged`, with no import of the merge module.
 */
@Injectable()
class MarksFollowMerge {
  constructor(@InjectTransaction() private readonly db: Database) {}

  @OnDomainEvent(defineEvent<RecordMergedPayload>('testItem.merged'), {
    consumer: 'test-marks-merge',
  })
  async moved({ id, duplicateId }: RecordMergedPayload) {
    await this.db
      .update(testRecordMarks)
      .set({ recordId: id })
      .where(
        and(
          eq(testRecordMarks.subject, 'TestItem'),
          eq(testRecordMarks.recordId, duplicateId),
        ),
      );
  }
}

@Module({ providers: [MarksFollowMerge] })
class MarksFollowModule {}

/** Each merge the add-ons were told of (RecordHooks.merged), from → to. */
const told: [string, string][] = [];

/**
 * An add-on's `merged` hook, as tags, comments, attachments, favorites and
 * watchers have: run in the merge's transaction. Each add-on tests its own
 * hook (test/records.ts, mergeTestItems); this proves the merge calls it.
 */
@RecordExtension()
@Injectable()
class MergedHookProbe implements RecordHooks {
  constructor(@InjectRecord() readonly record: RecordDeclaration) {}

  merged({ from, to }: { from: RecordRow; to: RecordRow }) {
    told.push([from.id, to.id]);
    return Promise.resolve();
  }
}

/** The values ExtrasProbe shows, by the record's id. */
const extras = new Map<string, Record<string, unknown>>();
/** The body of each update, as it was given to it. */
const updates: Record<string, unknown>[] = [];

/**
 * An add-on that keeps values people set on a record, as custom fields do
 * (RecordHooks.mergeFields): shown as `extras`, changed by an update's `extras`.
 */
@RecordExtension()
@Injectable()
class ExtrasProbe implements RecordHooks {
  constructor(@InjectRecord() readonly record: RecordDeclaration) {}

  present(_by: unknown, views: Record<string, unknown>[]) {
    return Promise.resolve(
      views.map((view) => ({
        ...view,
        extras: extras.get(view.id as string) ?? {},
      })),
    );
  }

  updating({ input }: { input: Record<string, unknown> }) {
    updates.push(input);
    return Promise.resolve();
  }

  mergeFields() {
    return Promise.resolve([
      { name: 'extras.vat', label: 'VAT number' },
      { name: 'extras.tier', label: 'Tier' },
      // A name every object has.
      { name: 'extras.constructor', label: 'Builder' },
      { name: 'extras.code', label: 'Code', required: true },
    ]);
  }
}

@Module({})
class ProbesHost {}
const probes: DynamicModule = {
  module: ProbesHost,
  imports: [
    RecordsModule,
    // What the add-on shows is granted as one field, as a feature may declare it.
    AccessModule.forFeature(
      definePermissions({ subjects: { TestItem: { fields: { extras: {} } } } }),
    ),
  ],
  providers: [
    { provide: RECORD, useValue: TEST_ITEM },
    MergedHookProbe,
    ExtrasProbe,
  ],
};

describe('merging duplicates (e2e)', () => {
  let app: NestNodeApplication;
  let tenantId: string;
  let admin: Member;
  let editor: Member;
  let viewer: Member;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      MarksFollowModule,
      testItemsModule({
        imports: [MergeModule.forRecord(TEST_ITEM), probes],
      }),
    );
    ({ tenantId, admin, editor, viewer } = await recordsTenant(app));
  });

  afterAll(async () => {
    await app?.close();
  });

  const call = (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  const item = (body: object, headers = admin.headers) =>
    createTestItem(app, headers, body);
  const merge = (
    id: string,
    body: object,
    path = 'merge',
    headers = admin.headers,
  ) => call('POST', `/v1/test-items/${id}/${path}`, headers, body);
  const db = () => app.get<Database>(getDrizzleToken());
  const inTenant = <T>(work: () => Promise<T>) =>
    app.get(Tenancy).run(tenantId, work);
  /** A member whose one role holds these permissions on test items. */
  async function memberWho(...permissions: Partial<PermissionInput>[]) {
    const role = await call('POST', '/v1/access/roles', admin.headers, {
      name: `Role ${randomUUID().slice(0, 6)}`,
      permissions: permissions.map((permission) => ({
        subject: 'TestItem',
        conditions: [],
        ...permission,
      })),
    });
    expect(role.statusCode, role.body).toBe(201);
    return member(app, tenantId, [role.json().id]);
  }

  it('finds duplicates by the title, before a create and for a record, among readable ones', async () => {
    const title = `Acme ${randomUUID().slice(0, 6)}`;
    const first = await item({ title });
    const second = await item({ title: `  ${title.toUpperCase()} ` });
    await item({ title: 'Other' });

    const before = await call(
      'POST',
      '/v1/test-items/duplicates',
      admin.headers,
      {
        values: { title: title.toLowerCase() },
      },
    );
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().items.map((d: { id: string }) => d.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(before.json().items[0].matched).toEqual([['title']]);

    const of = await call(
      'GET',
      `/v1/test-items/${first.id}/duplicates`,
      admin.headers,
    );
    expect(of.json().items.map((d: { id: string }) => d.id)).toEqual([
      second.id,
    ]);

    // Nothing to match by: nothing found.
    const none = await call(
      'POST',
      '/v1/test-items/duplicates',
      admin.headers,
      {
        values: { body: 'x' },
      },
    );
    expect(none.json().items).toEqual([]);

    // Only what the caller may read: the other editor's records are not theirs.
    const mine = await item({ title }, editor.headers);
    const asEditor = await call(
      'POST',
      '/v1/test-items/duplicates',
      editor.headers,
      {
        values: { title },
      },
    );
    expect(asEditor.json().items.map((d: { id: string }) => d.id)).toEqual([
      mine.id,
    ]);

    // Another tenant's record is never a duplicate.
    const elsewhere = await tenantWithAdmin(app);
    const foreign = await call(
      'POST',
      '/v1/test-items/duplicates',
      elsewhere.admin.headers,
      {
        values: { title },
      },
    );
    expect(foreign.json().items).toEqual([]);
  });

  it('finds duplicates by an index, not by reading every record of the tenant', async () => {
    const large = await recordsTenant(app);
    await manyTestItems(large.tenantId, large.admin.id, 5_000);
    const { id } = await item({ title: ' ITEM 7' }, large.admin.headers);
    let found: { record: { title: string } }[] = [];
    const statements = await captured(async () => {
      const answer = await call(
        'GET',
        `/v1/test-items/${id}/duplicates`,
        large.admin.headers,
      );
      found = answer.json().items;
    });
    expect(found.map((d) => d.record.title)).toEqual(['Item 7']);
    expect(
      await indexConditions(statements, [
        process.env.DATABASE_URL!,
        process.env.DATABASE_MAINTENANCE_URL!,
      ]),
    ).toContainEqual(expect.stringContaining('title_match_key'));
  });

  it('previews, then merges: chosen values, references, the duplicate in the bin, add-ons following; audited', async () => {
    const title = `Merge ${randomUUID().slice(0, 6)}`;
    const survivor = await item({ title, body: 'Old' });
    const code = `C-${randomUUID()}`;
    const duplicate = await item({ title, body: 'New', code });
    const child = await item({ title: 'Child', parentId: duplicate.id });
    await inTenant(() =>
      db()
        .insert(testRecordMarks)
        .values({ subject: 'TestItem', recordId: duplicate.id, mark: 'vip' }),
    );

    const body = {
      duplicateId: duplicate.id,
      fields: { body: 'duplicate', code: 'duplicate' },
    };
    const preview = await merge(survivor.id, body, 'merge/preview');
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().result).toMatchObject({ title, body: 'New' });
    expect(preview.json().fields).toContainEqual({
      name: 'body',
      survivor: 'Old',
      duplicate: 'New',
      differs: true,
      keep: 'duplicate',
    });
    expect(preview.json().moves.references).toEqual([
      { subject: 'TestItem', field: 'parentId', count: 1 },
    ]);
    // A preview changes nothing.
    expect(
      (await call('GET', `/v1/test-items/${duplicate.id}`, admin.headers))
        .statusCode,
    ).toBe(200);

    const merged = await merge(survivor.id, body);
    expect(merged.statusCode, merged.body).toBe(200);
    expect(merged.json()).toMatchObject({
      id: survivor.id,
      title,
      body: 'New',
      code,
    });
    expect(
      (await call('GET', `/v1/test-items/${duplicate.id}`, admin.headers))
        .statusCode,
    ).toBe(404);
    const moved = await call(
      'GET',
      `/v1/test-items/${child.id}`,
      admin.headers,
    );
    expect(moved.json().parentId).toBe(survivor.id);

    const entries = await inTenant(() =>
      db()
        .select({ action: auditLog.action, details: auditLog.details })
        .from(auditLog)
        .where(eq(auditLog.targetId, survivor.id)),
    );
    const entry = entries.find((e) => e.action === 'testItem.merged');
    expect(entry?.details).toMatchObject({
      duplicateId: duplicate.id,
      fields: ['body', 'code'],
      references: [{ subject: 'TestItem', field: 'parentId', ids: [child.id] }],
    });
    // The record's own entries, from its store.
    expect(entries.map((e) => e.action)).toContain('testItem.updated');

    // The add-on follows after the commit, from the event.
    await vi.waitFor(
      async () => {
        const rows = await inTenant(() =>
          db()
            .select()
            .from(testRecordMarks)
            .where(eq(testRecordMarks.recordId, survivor.id)),
        );
        expect(rows.map((r) => r.mark)).toEqual(['vip']);
      },
      { timeout: 20_000, interval: 200 },
    );

    // Done once: a repeat finds the duplicate gone. Restoring it is refused
    // while the survivor holds its unique code.
    expect((await merge(survivor.id, body)).statusCode).toBe(404);
    const restore = await call(
      'POST',
      `/v1/test-items/${duplicate.id}/restore`,
      admin.headers,
    );
    expect(restore.statusCode).toBe(409);
    expect(restore.json().code).toBe('testItem_taken');
  });

  it('takes changing every record referring to the duplicate, in the recycle bin too', async () => {
    const title = `Own ${randomUUID().slice(0, 6)}`;
    const survivor = await item({ title }, editor.headers);
    const duplicate = await item({ title }, editor.headers);
    // Someone else's record refers to the duplicate, then goes to the bin.
    const child = await item({ title: 'Child', parentId: duplicate.id });
    await call('DELETE', `/v1/test-items/${child.id}`, admin.headers);

    const refused = await merge(
      survivor.id,
      { duplicateId: duplicate.id },
      'merge',
      editor.headers,
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('merge_references_forbidden');
    expect(
      (await call('GET', `/v1/test-items/${duplicate.id}`, editor.headers))
        .statusCode,
    ).toBe(200);

    // Whoever may change it merges, and the binned child follows the survivor.
    expect(
      (await merge(survivor.id, { duplicateId: duplicate.id })).statusCode,
    ).toBe(200);
    const restored = await call(
      'POST',
      `/v1/test-items/${child.id}/restore`,
      admin.headers,
    );
    expect(restored.json().parentId).toBe(survivor.id);
  });

  it('refuses moving a reference whose field the merger may not change', async () => {
    // Changes and deletes every item, but never which one an item belongs to.
    const merger = await memberWho(
      { action: 'read' },
      { action: 'update', fields: ['body'] },
      { action: 'delete' },
    );
    const title = `Parent ${randomUUID().slice(0, 6)}`;
    const survivor = await item({ title });
    const duplicate = await item({ title });
    const child = await item({ title: 'Child', parentId: duplicate.id });

    const refused = await merge(
      survivor.id,
      { duplicateId: duplicate.id },
      'merge',
      merger.headers,
    );
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({
      code: 'merge_references_forbidden',
      field: 'parentId',
    });
    expect(
      (await call('GET', `/v1/test-items/${child.id}`, admin.headers)).json()
        .parentId,
    ).toBe(duplicate.id);
  });

  it("shows how the values an add-on keeps differ, and sets those chosen by the survivor's update", async () => {
    updates.length = 0;
    const title = `Extras ${randomUUID().slice(0, 6)}`;
    const survivor = await item({ title });
    const duplicate = await item({ title });
    extras.set(survivor.id, { tier: 'silver', constructor: 'Acme', code: 'A' });
    extras.set(duplicate.id, { tier: 'gold', vat: 'DE123456789' });

    // Nothing chosen: the survivor keeps its own, and the preview shows what would be lost.
    const duplicateId = duplicate.id;
    const seen = await merge(survivor.id, { duplicateId }, 'merge/preview');
    expect(seen.statusCode, seen.body).toBe(200);
    expect(
      seen
        .json<MergePreview>()
        .fields.filter((field) => field.differs)
        .map((f) => [f.name, f.label, f.survivor, f.duplicate, f.keep]),
    ).toEqual([
      ['extras.vat', 'VAT number', null, 'DE123456789', 'survivor'],
      ['extras.tier', 'Tier', 'silver', 'gold', 'survivor'],
      ['extras.constructor', 'Builder', 'Acme', null, 'survivor'],
      // Not the required code: the duplicate has none to give.
    ]);

    // One taken, one emptied (the duplicate has none), the other as it was.
    const fields = {
      'extras.vat': 'duplicate',
      'extras.constructor': 'duplicate',
    };
    const body = { duplicateId, fields };
    const preview = await merge(survivor.id, body, 'merge/preview');
    expect(preview.json().result.extras).toEqual({
      tier: 'silver',
      vat: 'DE123456789',
      code: 'A',
    });
    const merged = await merge(survivor.id, body);
    expect(merged.statusCode, merged.body).toBe(200);
    expect(updates).toEqual([
      { extras: { vat: 'DE123456789', constructor: null } },
    ]);
    const [entry] = await inTenant(() =>
      db()
        .select({ details: auditLog.details })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.targetId, survivor.id),
            eq(auditLog.action, 'testItem.merged'),
          ),
        ),
    );
    expect(entry?.details).toMatchObject({ fields: Object.keys(fields) });
  });

  it("offers an add-on's values only when the merger may read them on both and change them", async () => {
    for (const rules of [
      // Reads them on their own items only: not on the duplicate.
      [
        { action: 'read', fields: [] },
        { action: 'read', conditions: [{ key: 'mine' }] },
        { action: 'update' },
      ],
      // Reads them on both, and changes the body only.
      [{ action: 'read' }, { action: 'update', fields: ['body'] }],
    ]) {
      const merger = await memberWho(
        ...rules,
        { action: 'create' },
        { action: 'delete' },
      );
      const title = `Hidden ${randomUUID().slice(0, 6)}`;
      const survivor = await item({ title }, merger.headers);
      const duplicate = await item({ title });
      extras.set(duplicate.id, { vat: 'DE123456789' });
      const ask = (fields: object, path?: string) =>
        merge(
          survivor.id,
          { duplicateId: duplicate.id, fields },
          path,
          merger.headers,
        );

      const seen = await ask({}, 'merge/preview');
      expect(seen.statusCode, seen.body).toBe(200);
      expect(
        seen.json<MergePreview>().fields.map((field) => field.name),
      ).not.toContain('extras.vat');
      const refused = await ask({ 'extras.vat': 'duplicate' });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json()).toMatchObject({
        code: 'field_forbidden',
        fields: ['extras.vat'],
      });
    }
  });

  it('refuses what it should, changing nothing', async () => {
    const title = `Refuse ${randomUUID().slice(0, 6)}`;
    const survivor = await item({ title });
    const duplicate = await item({ title, body: 'Kept' });

    expect(
      (await merge(survivor.id, { duplicateId: survivor.id })).statusCode,
    ).toBe(422);
    expect(
      (
        await merge(
          survivor.id,
          { duplicateId: duplicate.id },
          'merge',
          viewer.headers,
        )
      ).statusCode,
    ).toBe(403);

    // The survivor would refer to the duplicate, about to go.
    const child = await item({ title, parentId: duplicate.id });
    const self = await merge(child.id, { duplicateId: duplicate.id });
    expect(self.statusCode).toBe(422);
    expect(self.json().code).toBe('merge_self_reference');

    // Under a legal hold, the duplicate stays.
    await call('POST', '/v1/legal-holds', admin.headers, {
      subject: 'TestItem',
      recordId: duplicate.id,
      reason: 'Case',
    });
    const held = await merge(survivor.id, {
      duplicateId: duplicate.id,
      fields: { body: 'duplicate' },
    });
    expect(held.statusCode).toBe(409);
    expect(held.json().code).toBe('legal_hold');
    const after = await call(
      'GET',
      `/v1/test-items/${survivor.id}`,
      admin.headers,
    );
    expect(after.json().body ?? null).toBeNull();
    const kept = await call('GET', `/v1/test-items/${child.id}`, admin.headers);
    expect(kept.json().parentId).toBe(duplicate.id);
  });

  it('says it takes merge in the list description; a record without a recycle bin cannot', async () => {
    const lists = await call('GET', '/v1/lists/TestItem', admin.headers);
    expect(lists.json().capabilities).toMatchObject({ merge: true });
    expect(() =>
      MergeModule.forRecord({ ...TEST_ITEM, softDelete: false }),
    ).toThrow(/softDelete/);
  });

  it("tells the add-ons' merged hooks, from the duplicate to the survivor", async () => {
    const title = `Hooked ${randomUUID()}`;
    const survivor = await item({ title });
    const duplicate = await item({ title });
    updates.length = 0;
    const merged = await merge(survivor.id, { duplicateId: duplicate.id });
    expect(merged.statusCode, merged.body).toBe(200);
    expect(told).toContainEqual([duplicate.id, survivor.id]);
    // No value taken, but its files: whoever may refuse a change of the survivor was asked.
    expect(updates).toEqual([{}]);
  });
});
