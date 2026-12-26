import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import {
  recordsTenant,
  testItemModules,
  unitWithLead,
} from '../../../test/records.js';
import type { Database } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { CustomFieldsModule } from '../custom-fields/custom-fields.module.js';
import {
  CUSTOM_FIELDS_BODY,
  CUSTOM_FIELDS_RESPONSE,
} from '../custom-fields/custom-fields.schemas.js';
import { ViewsModule } from './views.module.js';
import { savedViews } from './views.tables.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.IDEMPOTENCY = 'optional';
});

describe('saved views (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      testItemsModule({
        imports: [CustomFieldsModule.forRecord(TEST_ITEM)],
        body: CUSTOM_FIELDS_BODY,
        response: CUSTOM_FIELDS_RESPONSE,
      }),
      ViewsModule,
    );
    team = await recordsTenant(app);
  });
  afterAll(() => app.close());

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    headers: Record<string, string>,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  const save = (headers: Record<string, string>, payload: object) =>
    call('POST', '/v1/views', headers, {
      subject: TEST_ITEM.subject,
      ...payload,
    });
  let counter = 0;
  const name = () => `View ${++counter}-${Date.now()}`;

  it('keeps a private view for its owner alone', async () => {
    const label = name();
    const created = await save(team.editor.headers, {
      name: label,
      query: { status: 'draft', sort: '-createdAt' },
      columns: ['title', 'status'],
    });
    expect(created.statusCode).toBe(201);
    const view = created.json<{
      id: string;
      mine: boolean;
      editable: boolean;
    }>();
    expect(view).toMatchObject({ mine: true, editable: true });

    const mine = await call('GET', '/v1/views', team.editor.headers);
    expect(
      mine.json<{ items: { id: string }[] }>().items.map((v) => v.id),
    ).toContain(view.id);
    const theirs = await call('GET', '/v1/views', team.other.headers);
    expect(
      theirs.json<{ items: { id: string }[] }>().items.map((v) => v.id),
    ).not.toContain(view.id);
    expect(
      (await call('GET', `/v1/views/${view.id}`, team.other.headers))
        .statusCode,
    ).toBe(404);
    // A name is unique per place, whatever its case.
    const again = await save(team.editor.headers, {
      name: label.toUpperCase(),
    });
    expect(again.statusCode).toBe(409);
    // Another owner may use it.
    expect((await save(team.other.headers, { name: label })).statusCode).toBe(
      201,
    );
  });

  it('applies a view as the list route takes it, columns included', async () => {
    const created = await save(team.editor.headers, {
      name: name(),
      query: { status: 'draft' },
      columns: ['title', 'status'],
    });
    const applied = await call(
      'GET',
      `/v1/views/${created.json<{ id: string }>().id}/apply`,
      team.editor.headers,
    );
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({
      params: { status: 'draft', fields: 'title,status' },
      columns: ['title', 'status'],
      hiddenColumns: [],
    });
  });

  it("keeps a filter and a column of the tenant's custom fields", async () => {
    const field = await call('POST', '/v1/custom-fields', team.admin.headers, {
      subject: TEST_ITEM.subject,
      key: 'region',
      label: 'Region',
      type: 'text',
      filterable: true,
    });
    expect(field.statusCode, field.body).toBe(201);
    const created = await save(team.editor.headers, {
      name: name(),
      query: { 'custom.region': 'EU' },
      columns: ['title', 'custom.region'],
    });
    expect(created.statusCode, created.body).toBe(201);
    const applied = await call(
      'GET',
      `/v1/views/${created.json<{ id: string }>().id}/apply`,
      team.editor.headers,
    );
    expect(applied.json()).toMatchObject({
      params: { 'custom.region': 'EU', fields: 'title,custom.region' },
      hiddenColumns: [],
    });
  });

  it.each([
    ['User', {}],
    ['Audit', { action: 'view.created' }],
    ['SignIn', { result: 'failure' }],
  ])(
    "lists, applies and deletes a view of %s, no record's list",
    async (subject, query) => {
      const { headers } = team.admin;
      const created = await save(headers, { subject, name: name(), query });
      expect(created.statusCode, created.body).toBe(201);
      const { id } = created.json<{ id: string }>();

      const listed = await call('GET', `/v1/views?subject=${subject}`, headers);
      expect(
        listed.json<{ items: { id: string }[] }>().items.map((v) => v.id),
      ).toEqual([id]);
      const applied = await call('GET', `/v1/views/${id}/apply`, headers);
      expect(applied.json()).toMatchObject({ params: query });
      const deleted = await call('DELETE', `/v1/views/${id}`, headers);
      expect(deleted.statusCode).toBe(204);
    },
  );

  it('refuses what the list would refuse', async () => {
    const bad = async (payload: object) => {
      const response = await save(team.editor.headers, {
        name: name(),
        ...payload,
      });
      return {
        status: response.statusCode,
        paths: (
          response.json<{ errors?: { path: string }[] }>().errors ?? []
        ).map((e) => e.path),
      };
    };
    expect(await bad({ subject: 'Nothing' })).toEqual({
      status: 400,
      paths: ['subject'],
    });
    expect(await bad({ query: { limit: '5' } })).toEqual({
      status: 400,
      paths: ['query.limit'],
    });
    expect(await bad({ query: { nope: 'x' } })).toEqual({
      status: 400,
      paths: ['query.nope'],
    });
    expect(await bad({ columns: ['nope'] })).toEqual({
      status: 400,
      paths: ['columns'],
    });
    // Someone who may not read the list may not save a view of it.
    const forbidden = await save(team.nobody.headers, { name: name() });
    expect(forbidden.statusCode).toBe(403);
  });

  it('shares with the tenant only through Access.manageViews', async () => {
    const label = name();
    expect(
      (await save(team.editor.headers, { name: label, visibility: 'tenant' }))
        .statusCode,
    ).toBe(403);
    const shared = await save(team.admin.headers, {
      name: label,
      visibility: 'tenant',
    });
    expect(shared.statusCode).toBe(201);
    const id = shared.json<{ id: string }>().id;
    // Everyone who reads the list sees it; they cannot change it.
    const seen = await call('GET', `/v1/views/${id}`, team.viewer.headers);
    expect(seen.json()).toMatchObject({ mine: false, editable: false });
    expect(
      (
        await call('PATCH', `/v1/views/${id}`, team.viewer.headers, {
          name: 'x',
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await call('DELETE', `/v1/views/${id}`, team.admin.headers)).statusCode,
    ).toBe(204);
  });

  it("shares with a unit's members, and only members share with it", async () => {
    const { unitId, worker } = await unitWithLead(app, team);
    const label = name();
    // The editor of another place is no member of the unit.
    expect(
      (
        await save(team.editor.headers, {
          name: label,
          visibility: 'unit',
          unitId,
        })
      ).statusCode,
    ).toBe(403);
    const created = await save(worker.headers, {
      name: label,
      visibility: 'unit',
      unitId,
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;
    expect(
      (await call('GET', `/v1/views/${id}`, team.editor.headers)).statusCode,
    ).toBe(404);
    expect(
      (await call('GET', `/v1/views/${id}`, worker.headers)).statusCode,
    ).toBe(200);
    // Back to private: only its owner.
    const priv = await call('PATCH', `/v1/views/${id}`, worker.headers, {
      visibility: 'private',
    });
    expect(priv.json()).toMatchObject({ visibility: 'private', unitId: null });
  });

  it('answers 404 to a change of a view that is being deleted', async () => {
    const created = await save(team.editor.headers, { name: name() });
    const { id } = created.json<{ id: string }>();
    const db = app.get<Database>(getDrizzleToken());
    let change!: ReturnType<typeof call>;
    await app.get(Tenancy).run(team.tenantId, () =>
      db.transaction(async (tx) => {
        await tx.delete(savedViews).where(eq(savedViews.id, id));
        // Found by the change's read, which doesn't see the delete yet.
        change = call('PATCH', `/v1/views/${id}`, team.editor.headers, {
          name: name(),
        });
        void change.then(() => undefined);
        await vi.waitFor(async () => {
          const waiting = await db
            .select({ query: sql`query` })
            .from(sql`pg_stat_activity`)
            .where(
              sql`wait_event_type = 'Lock' and query like 'update "saved_views"%'`,
            );
          expect(waiting).toHaveLength(1);
        }, 5000);
      }),
    );
    expect((await change).statusCode).toBe(404);
  });

  it('deletes a view once when two delete it at once', async () => {
    const created = await save(team.editor.headers, { name: name() });
    const { id } = created.json<{ id: string }>();
    const db = app.get<Database>(getDrizzleToken());
    let deletes!: ReturnType<typeof call>[];
    await app.get(Tenancy).run(team.tenantId, () =>
      db.transaction(async (tx) => {
        await tx
          .select()
          .from(savedViews)
          .where(eq(savedViews.id, id))
          .for('update');
        // Both find the view, then wait at their delete.
        deletes = [1, 2].map(() =>
          call('DELETE', `/v1/views/${id}`, team.editor.headers),
        );
        for (const sent of deletes) void sent.then(() => undefined);
        await vi.waitFor(async () => {
          const waiting = await db
            .select({ query: sql`query` })
            .from(sql`pg_stat_activity`)
            .where(
              sql`datname = current_database() and wait_event_type = 'Lock' and query like 'delete from "saved_views"%'`,
            );
          expect(waiting).toHaveLength(2);
        }, 5000);
      }),
    );
    const statuses = (await Promise.all(deletes)).map((r) => r.statusCode);
    expect(statuses.sort()).toEqual([204, 404]);
    const audited = await app.get(Tenancy).run(team.tenantId, () =>
      db
        .select()
        .from(auditLog)
        .where(
          and(eq(auditLog.action, 'view.deleted'), eq(auditLog.targetId, id)),
        ),
    );
    expect(audited).toHaveLength(1);
  });
});
