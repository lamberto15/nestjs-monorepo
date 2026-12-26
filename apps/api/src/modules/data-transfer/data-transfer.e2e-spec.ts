import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { StorageDisk } from '@nestjs/storage';
import { Job, type Queue } from 'bullmq';
import { asc, eq, inArray, like } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { readXlsx } from 'turbosheet';
import { z } from 'zod';
import { actingAs, member } from '../../../test/access.js';
import { accessTokenFor } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import { testItems } from '../../../test/fixtures/test-items/test-items.tables.js';
import {
  createTestItem,
  unitCreator,
  unitWithLead,
  type Headers,
  recordsTenant,
  testItemModules,
} from '../../../test/records.js';
import type { Database } from '../../core/database/database.js';
import { SharedLocksModule } from '../../core/locks/locks.module.js';
import { Events } from '../../core/outbox/events.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { userRoles } from '../../iam/access/access.tables.js';
import { AccessService } from '../../iam/access/access.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import { auditLog } from '../../iam/audit/audit.tables.js';
import { ImpersonationModule } from '../../iam/impersonation/impersonation.module.js';
import { Realtime } from '../realtime/realtime.service.js';
import { Records } from '../records/records.service.js';
import { PeopleModule } from '../people/people.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { TestStagesModule } from '../../../test/fixtures/stages/test-stages.module.js';
import { DataTransferModule } from './data-transfer.module.js';
import { DataTransferRepository } from './data-transfer.repository.js';
import {
  dataExportReady,
  dataFailed,
  dataImportFinished,
  dataProgress,
  transferFinished,
} from './data-transfer.events.js';
import { DataTransferProcessor } from './data-transfer.processor.js';
import { DATA_TRANSFERS, transferKey } from './data-transfer.service.js';
import { ImportLimits } from './import-limits.js';
import { ListExport, type ListExporter } from './list-exporters.js';
import { TransferFilesSweep } from './transfer-files.sweep.js';
import { RecordTransfers } from './record-transfers.js';
import { TRANSFER_KEPT_MS } from './transfer-retention.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    IMPERSONATION: 'on',
    STORAGE_DRIVER: 'memory',
    IMPORT_MAX_ROWS: '20',
    // These tests start more in a minute than one person may.
    RATE_LIMIT_MULTIPLIER: '10',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-data-transfer-${process.pid}-${Date.now()}`,
  });
});

/** The path and query of a signed URL: the tests reach the app without a port. */
const local = (url: string) => {
  const { pathname, search } = new URL(url);
  return pathname + search;
};

/** A multipart body: the text fields, then the file. */
function multipart(
  fields: Record<string, string>,
  file: { bytes: Buffer | string; name: string; type: string },
) {
  const boundary = `----test${randomUUID()}`;
  const parts = Object.entries(fields).map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  );
  const payload = Buffer.concat([
    Buffer.from(parts.join('')),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
    ),
    Buffer.from(file.bytes),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

type Transfer = {
  id: string;
  status: string;
  error?: string;
  result?: {
    rows: number;
    url?: string;
    imported?: number;
    created?: number;
    updated?: number;
    failed?: number;
    errorsUrl?: string;
    stopped?: { row: number; message: string };
  };
};

const visitFilters = z.object({
  days: z.coerce.number().int().max(1000),
  sort: z.enum(['day', '-day']).default('day'),
});

/** Rows that are no record's, two a batch. */
@ListExport()
class VisitsExport implements ListExporter<typeof visitFilters> {
  readonly name = 'visits';
  readonly label = 'Visits';
  readonly subject = 'TestItem';
  readonly columns = [{ key: 'day' }, { key: 'by', header: 'visitor' }];
  readonly filters = visitFilters;

  async *pages(
    principal: { id: string },
    { days, sort }: z.output<typeof visitFilters>,
  ) {
    const all = Array.from({ length: days }, (_, i) => ({
      day: sort === 'day' ? i + 1 : days - i,
      by: principal.id,
    }));
    for (let i = 0; i < days; i += 2) yield all.slice(i, i + 2);
  }
}

@Module({ imports: [DataTransferModule], providers: [VisitsExport] })
class VisitsModule {}

describe('data transfer (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      StorageModule,
      SharedLocksModule,
      // Names the owners in exports (@ActorNameSource()).
      PeopleModule,
      ImpersonationModule,
      testItemsModule({ imports: [DataTransferModule.forRecord(TEST_ITEM)] }),
      // Codes unique within their test item: files name them by a path.
      TestStagesModule,
      VisitsModule,
    );
    team = await recordsTenant(app);
  });
  afterAll(async () => {
    await app
      ?.get<Queue>(getQueueToken(DATA_TRANSFERS))
      .obliterate({ force: true });
    await app?.close();
  });

  const get = (url: string, headers: Headers = team.editor.headers) =>
    app.inject({ method: 'GET', url, headers });

  /** Waits until the transfer ended, as its owner sees it. */
  async function settled(id: string, headers: Headers = team.editor.headers) {
    for (let tries = 0; tries < 400; tries++) {
      const transfer = (
        await get(`/v1/data/transfers/${id}`, headers)
      ).json<Transfer>();
      if (['completed', 'failed', 'cancelled'].includes(transfer.status)) {
        return transfer;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Transfer ${id} did not end`);
  }

  const startExport = (payload: object = {}, headers = team.editor.headers) =>
    app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers,
      payload: { name: 'test-items', ...payload },
    });

  const exportOf = async (payload: object, headers = team.editor.headers) => {
    const started = await startExport(payload, headers);
    expect(started.statusCode).toBe(202);
    return settled(started.json<{ id: string }>().id, headers);
  };

  const importOf = async (
    csv: Buffer | string,
    fields: Record<string, string> = {},
    headers: Headers = team.editor.headers,
  ) => {
    const body = multipart(
      { name: 'test-items', ...fields },
      { bytes: csv, name: 'items.csv', type: 'text/csv' },
    );
    return app.inject({
      method: 'POST',
      url: '/v1/data/imports',
      headers: { ...headers, ...body.headers },
      payload: body.payload,
    });
  };

  const cancel = (id: string, headers: Headers = team.editor.headers) =>
    app.inject({
      method: 'POST',
      url: `/v1/data/transfers/${id}/cancel`,
      headers,
    });

  /** What the audit log says was done to a transfer. */
  const audited = (id: string) =>
    app.get(Tenancy).run(team.tenantId, async () => {
      const entries = await app
        .get<Database>(getDrizzleToken())
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.targetId, id))
        .orderBy(asc(auditLog.id));
      return entries.map((entry) => entry.action);
    });

  const titles = async (headers = team.editor.headers) =>
    (await get('/v1/test-items?limit=100', headers))
      .json<{ items: { title: string }[] }>()
      .items.map((item) => item.title)
      .sort();

  it('lists what the caller may export and import', async () => {
    const catalog = (await get('/v1/data')).json<{
      exports: { name: string; columns: string[] }[];
      imports: {
        name: string;
        matchKeys: string[];
        columns: { name: string }[];
      }[];
    }>();
    // The test stages are there too (one test below).
    const items = catalog.exports.find((e) => e.name === 'test-items');
    expect(items).toMatchObject({ name: 'test-items', subject: 'TestItem' });
    expect(items!.columns).toEqual(
      expect.arrayContaining(['id', 'title', 'status', 'owner', 'createdAt']),
    );
    const imports = catalog.imports.find((i) => i.name === 'test-items');
    expect(imports).toMatchObject({ matchKeys: ['id', 'code'] });
    // A read-only field is no import column.
    expect(imports!.columns.map((c) => c.name)).not.toContain('words');

    const none = (await get('/v1/data', team.nobody.headers)).json<{
      exports: unknown[];
      imports: unknown[];
    }>();
    expect(none).toMatchObject({ exports: [], imports: [] });
  });

  it('exports what the list shows the caller, as CSV and Excel, to its owner only', async () => {
    await createTestItem(app, team.editor.headers, {
      title: 'Alpha',
      status: 'done',
    });
    await createTestItem(app, team.editor.headers, { title: 'Beta' });
    await createTestItem(app, team.other.headers, { title: 'Not mine' });

    const csv = await exportOf({ format: 'csv', sort: 'title' });
    expect(csv).toMatchObject({ status: 'completed', result: { rows: 2 } });
    const file = await app.inject({
      method: 'GET',
      url: local(csv.result!.url!),
    });
    expect(file.statusCode).toBe(200);
    const lines = file.body
      .replace(/^\u{feff}/u, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toMatch(/^id,title,body,publishedAt \(UTC\),code,status,/);
    expect(lines.slice(1).map((line) => line.split(',')[1])).toEqual([
      'Alpha',
      'Beta',
    ]);

    // Filtered as the list route filters.
    const done = await exportOf({ filters: { status: 'done' } });
    expect(done.result!.rows).toBe(1);

    const xlsx = await exportOf({ format: 'xlsx' });
    const workbook = readXlsx(
      (await app.inject({ method: 'GET', url: local(xlsx.result!.url!) }))
        .rawPayload,
    );
    expect(workbook.worksheets[0]!.rowCount).toBe(3);

    // Another person's transfer is not found; the owner's list has it.
    expect(
      (await get(`/v1/data/transfers/${csv.id}`, team.other.headers))
        .statusCode,
    ).toBe(404);
    const mine = (await get('/v1/data/transfers?kind=export')).json<{
      items: { id: string }[];
    }>();
    expect(mine.items.map((item) => item.id)).toContain(csv.id);
  });

  it('exports rows that are no record’s, to who may read their subject', async () => {
    type Catalog = { exports: { name: string }[]; imports: { name: string }[] };
    const named = async (headers: Headers) => {
      const { exports, imports } = (
        await get('/v1/data', headers)
      ).json<Catalog>();
      expect(imports.map(({ name }) => name)).not.toContain('visits');
      return exports.find(({ name }) => name === 'visits');
    };
    expect(await named(team.editor.headers)).toEqual({
      name: 'visits',
      label: 'Visits',
      subject: 'TestItem',
      columns: ['day', 'visitor'],
      formats: ['csv', 'xlsx'],
    });
    expect(await named(team.nobody.headers)).toBeUndefined();

    const done = await exportOf({
      name: 'visits',
      filters: { days: '3' },
      sort: '-day',
    });
    expect(done).toMatchObject({ status: 'completed', result: { rows: 3 } });
    const file = await app.inject({ url: local(done.result!.url!) });
    const { id } = team.editor;
    expect(file.body.replace(/^\u{feff}/u, '').trim()).toBe(
      ['day,visitor', `3,${id}`, `2,${id}`, `1,${id}`].join('\r\n'),
    );

    const refused = async (payload: object) => {
      const response = await startExport({ name: 'visits', ...payload });
      expect(response.statusCode).toBe(400);
      return response
        .json<{ errors: { path: string }[] }>()
        .errors.map(({ path }) => path);
    };
    expect(await refused({})).toEqual(['filters.days']);
    expect(
      await refused({ filters: { days: '3', day: '1' }, sort: 'by' }),
    ).toEqual(['sort', 'filters.day']);
    const nobody = await startExport(
      { name: 'visits', filters: { days: '3' } },
      team.nobody.headers,
    );
    expect(nobody.statusCode).toBe(403);
  });

  it('refuses rows that are no record’s to who lost the right before the worker ran', async () => {
    const { worker } = app.get(DataTransferProcessor);
    const leaver = await member(app, team.tenantId, ['editor']);
    await worker.pause();
    const started = await startExport(
      { name: 'visits', filters: { days: '3' } },
      leaver.headers,
    );
    const access = app.get(AccessService);
    const can = access.can.bind(access);
    const spy = vi
      .spyOn(access, 'can')
      .mockImplementation(async (principal, ...rest) =>
        principal?.kind === 'user' && principal.id === leaver.id
          ? false
          : can(principal, ...rest),
      );
    try {
      await worker.resume();
      const { id } = started.json<{ id: string }>();
      expect(await settled(id, leaver.headers)).toMatchObject({
        status: 'failed',
        error: 'Nothing to export named "visits".',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('runs an export again when its worker was lost', async () => {
    const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
    const { worker } = app.get(DataTransferProcessor);
    await worker.pause();
    const started = await startExport();
    const { id } = started.json<{ id: string }>();
    // As a lost worker leaves it: active, without a lock, seen so once already.
    const redis = (await queue.getBackend().client) as unknown as Redis;
    await redis.lmove(
      queue.toKey('wait'),
      queue.toKey('active'),
      'RIGHT',
      'LEFT',
    );
    await redis.sadd(queue.toKey('stalled'), id);
    await redis.del(queue.toKey('stalled-check'));
    await worker.resume();
    expect(await settled(id)).toMatchObject({ status: 'completed' });
  });

  it('refuses an export it cannot run, naming the filter', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers: team.editor.headers,
      payload: { name: 'test-items', filters: { status: 'nope' } },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ errors: { path: string }[] }>().errors[0]!.path).toMatch(
      /^filters\./,
    );
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers: team.editor.headers,
      payload: { name: 'nothing' },
    });
    expect(unknown.statusCode).toBe(404);
    const nobody = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers: team.nobody.headers,
      payload: { name: 'test-items' },
    });
    expect(nobody.statusCode).toBe(403);
  });

  it('lets a person have five exports and imports waiting or running', async () => {
    const { headers } = await member(app, team.tenantId, ['editor']);
    const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
    const ids: string[] = [];
    await queue.pause();
    try {
      // All at once: no two of them take the last place.
      const answers = await Promise.all(
        Array.from({ length: 7 }, () => startExport({}, headers)),
      );
      for (const answer of answers) {
        if (answer.statusCode === 202) ids.push(answer.json().id);
        else expect(answer.statusCode, answer.body).toBe(429);
      }
      expect(ids).toHaveLength(5);

      const refused = await importOf('title\nToo many\n', {}, headers);
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toMatchObject({ code: 'too_many_transfers' });
      // Its file went with it.
      const uploads = await app
        .get(StorageDisk)
        .list({ prefix: transferKey(team.tenantId, 'uploads/') });
      expect(uploads.entries).toEqual([]);

      // They are this person's alone.
      expect((await startExport({}, team.other.headers)).statusCode).toBe(202);
    } finally {
      await queue.resume();
    }
    for (const id of ids) await settled(id, headers);
    const again = await importOf('title\nRoom again\n', {}, headers);
    expect(again.statusCode, again.body).toBe(202);
    await settled(again.json<{ id: string }>().id, headers);
  });

  it('cancels what waits before it runs, and gives its place back', async () => {
    const { headers } = await member(app, team.tenantId, ['editor']);
    const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
    const ids: string[] = [];
    await queue.pause();
    try {
      ids.push((await importOf('title\nNever\n', {}, headers)).json().id);
      for (let i = 0; i < 4; i++) {
        ids.push((await startExport({}, headers)).json().id);
      }
      expect((await startExport({}, headers)).statusCode).toBe(429);

      // Its own person's alone.
      expect((await cancel(ids[0]!)).statusCode).toBe(404);
      for (const id of ids.slice(0, 2)) {
        const answer = await cancel(id, headers);
        expect(answer.statusCode, answer.body).toBe(200);
        expect(answer.json()).toMatchObject({ id, status: 'cancelled' });
      }
      const listed = await get('/v1/data/transfers?status=cancelled', headers);
      expect(
        listed.json<{ items: Transfer[] }>().items.map((item) => item.id),
      ).toEqual([ids[1], ids[0]]);

      const placed = await startExport({}, headers);
      expect(placed.statusCode).toBe(202);
      ids.push(placed.json().id);
    } finally {
      await queue.resume();
    }
    // The worker that takes them only ends them.
    await vi.waitFor(
      async () => {
        for (const id of ids.slice(0, 2)) {
          const over = (await get(`/v1/data/transfers/${id}`, headers)).json();
          expect(over.finishedAt).toEqual(expect.any(String));
          expect(over.status).toBe('cancelled');
          expect(over).not.toHaveProperty('result');
        }
      },
      { timeout: 10_000 },
    );
    expect(await titles(headers)).toEqual([]);
    expect(await audited(ids[0]!)).toEqual([
      'data.import-started',
      'data.import-cancelled',
    ]);
    const uploads = await app
      .get(StorageDisk)
      .list({ prefix: transferKey(team.tenantId, 'uploads/') });
    expect(uploads.entries).toEqual([]);
    for (const id of ids.slice(2)) {
      expect(await settled(id, headers)).toMatchObject({ status: 'completed' });
    }
  });

  it('cancels a running export at its next page, leaving no file', async () => {
    const push = vi.spyOn(app.get(Realtime), 'toPrincipal');
    let onePage!: () => void;
    const firstPage = new Promise<void>((resolve) => (onePage = resolve));
    let goOn!: () => void;
    const cancelled = new Promise<void>((resolve) => (goOn = resolve));
    let pages = 0;
    const read = vi
      .spyOn(app.get(RecordTransfers), 'pages')
      .mockImplementationOnce(async function* () {
        for (; pages < 5; pages++) {
          yield [{ title: `Page ${pages}` }];
          onePage();
          await cancelled;
        }
      });
    try {
      const { id } = (await startExport()).json<{ id: string }>();
      await firstPage;
      const answer = await cancel(id);
      expect(answer.json()).toMatchObject({ id, status: 'running' });
      goOn();

      const ended = await settled(id);
      expect(ended).toMatchObject({ status: 'cancelled' });
      expect(ended).not.toHaveProperty('result');
      expect(pages).toBe(1);
      expect(
        await app
          .get(StorageDisk)
          .exists(transferKey(team.tenantId, `${id}.csv`)),
      ).toBe(false);
      await vi.waitFor(() =>
        expect(push).toHaveBeenCalledWith(expect.anything(), dataFailed, {
          id,
          name: 'test-items',
          kind: 'export',
          error: 'You cancelled it.',
        }),
      );

      // Asked again, it stays as it is.
      expect((await cancel(id)).json()).toMatchObject({ status: 'cancelled' });
      expect(await audited(id)).toEqual([
        'data.export-started',
        'data.export-cancelled',
      ]);
    } finally {
      goOn();
      read.mockRestore();
      push.mockRestore();
    }
  });

  it('leaves a transfer that has ended as it is when it is cancelled', async () => {
    const { id } = await exportOf({});
    const answer = await cancel(id);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({
      status: 'completed',
      result: { url: expect.any(String) },
    });
    expect(await audited(id)).toEqual(['data.export-started', 'data.exported']);
  });

  it('leaves its file to an import that is queued when the request then fails', async () => {
    const { headers } = await member(app, team.tenantId, ['editor']);
    const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
    const record = vi
      .spyOn(app.get(AuditService), 'record')
      .mockRejectedValueOnce(new Error('The database is gone.'));
    await queue.pause();
    try {
      const started = await importOf('title\nQueued\n', {}, headers);
      expect(started.statusCode).toBe(500);
    } finally {
      record.mockRestore();
      await queue.resume();
    }
    await vi.waitFor(
      async () => expect(await titles(headers)).toEqual(['Queued']),
      { timeout: 10_000 },
    );
  });

  it('limits how many a person starts in a minute', async () => {
    const { headers } = await member(app, team.tenantId, []);
    const limit = 10 * Number(process.env.RATE_LIMIT_MULTIPLIER);
    for (const url of ['/v1/data/exports', '/v1/data/imports']) {
      const start = () => app.inject({ method: 'POST', url, headers });
      const answers = await Promise.all(Array.from({ length: limit }, start));
      expect(answers.filter((a) => a.statusCode === 429)).toEqual([]);
      const past = await start();
      expect(past.statusCode).toBe(429);
      expect(past.json()).toMatchObject({ code: 'rate_limited' });
    }
  });

  it('checks every row in a dry run, then writes the valid ones, with a report of the others', async () => {
    const csv = 'title,status\nImported one,done\n,draft\nImported two,bogus\n';
    const dry = await importOf(csv, { dryRun: 'true' });
    expect(dry.statusCode).toBe(202);
    const checked = await settled(dry.json<{ id: string }>().id);
    expect(checked.result).toMatchObject({ rows: 3, imported: 1, failed: 2 });
    expect(await titles()).not.toContain('Imported one');

    const errors = await app.inject({
      method: 'GET',
      url: local(checked.result!.errorsUrl!),
    });
    expect(errors.body).toMatch(/^\u{feff}?row,field,message\r\n2,title,/u);
    expect(errors.body).toMatch(/\r\n3,status,/);

    const real = await settled((await importOf(csv)).json<{ id: string }>().id);
    expect(real.result).toMatchObject({ imported: 1, failed: 2 });
    expect(await titles()).toContain('Imported one');
  });

  it('maps the file headers to the columns, and saves a mapping', async () => {
    const mapping = JSON.stringify({ Name: 'title', Internal: null });
    const done = await settled(
      (await importOf('Name,Internal\nMapped,x\n', { mapping })).json<{
        id: string;
      }>().id,
    );
    expect(done.result).toMatchObject({ imported: 1, failed: 0 });
    expect(await titles()).toContain('Mapped');

    // A target that is no column is refused before any work.
    expect(
      (
        await importOf('Name\nX\n', {
          mapping: JSON.stringify({ Name: 'words' }),
        })
      ).statusCode,
    ).toBe(400);

    const url = '/v1/data/imports/test-items/mappings';
    const saved = await app.inject({
      method: 'POST',
      url,
      headers: team.editor.headers,
      payload: { name: 'CRM', mapping: { Name: 'title' } },
    });
    expect(saved.statusCode).toBe(201);
    const again = await app.inject({
      method: 'POST',
      url,
      headers: team.other.headers,
      payload: { name: 'crm', mapping: { Name: 'title' } },
    });
    expect(again.statusCode).toBe(409);
    expect(
      (await get(url)).json<{ items: { name: string; stale: string[] }[] }>()
        .items,
    ).toEqual([expect.objectContaining({ name: 'CRM', stale: [] })]);
    expect((await get(url, team.nobody.headers)).statusCode).toBe(404);
    const removed = await app.inject({
      method: 'DELETE',
      url: `${url}/${saved.json<{ id: string }>().id}`,
      headers: team.editor.headers,
    });
    expect(removed.statusCode).toBe(204);
  });

  it('updates the record a match key finds, refusing keys it does not find', async () => {
    const item = await createTestItem(app, team.editor.headers, {
      title: 'Before',
      code: `C-${randomUUID().slice(0, 6)}`,
    });
    const code = item.code as string;
    const done = await settled(
      (
        await importOf(
          `code,title\n${code},After\nmissing,Other\n${code},Twice\n`,
          {
            matchOn: 'code',
          },
        )
      ).json<{ id: string }>().id,
    );
    expect(done.result).toMatchObject({ rows: 3, imported: 1, failed: 2 });
    const read = (await get(`/v1/test-items/${item.id}`)).json<{
      title: string;
    }>();
    expect(read.title).toBe('After');
    // Someone else's record is not found by its key.
    const theirs = await settled(
      (
        await importOf(
          `code,title\n${code},Taken\n`,
          { matchOn: 'code' },
          team.other.headers,
        )
      ).json<{ id: string }>().id,
      team.other.headers,
    );
    expect(theirs.result).toMatchObject({ imported: 0, failed: 1 });
  });

  it('counts in a dry run the records a match key would update, as the import then does', async () => {
    const { code } = await createTestItem(app, team.editor.headers, {
      code: `D-${randomUUID().slice(0, 6)}`,
    });
    const counts = async (dryRun: string, headers = team.editor.headers) => {
      const started = await importOf(
        `code,title\n${String(code)},New\nmissing,Other\n`,
        { matchOn: 'code', dryRun },
        headers,
      );
      return settled(started.json<{ id: string }>().id, headers);
    };
    // Who reads every record but changes only their own updates none.
    const reader = await member(app, team.tenantId, ['editor', 'viewer']);
    for (const dryRun of ['true', 'false']) {
      expect(await counts(dryRun)).toMatchObject({
        result: { rows: 2, created: 0, updated: 1, failed: 1 },
      });
      expect(await counts(dryRun, reader.headers)).toMatchObject({
        result: { rows: 2, created: 0, updated: 0, failed: 2 },
      });
    }
  });

  it('looks up the records of a dry run together, not one query a row', async () => {
    const items = [];
    for (let i = 0; i < 3; i++) {
      items.push(
        await createTestItem(app, team.editor.headers, {
          code: `G-${randomUUID().slice(0, 6)}`,
        }),
      );
    }
    const lookups = vi.spyOn(
      app.get(DataTransferRepository, { strict: false }),
      'recordsWhere',
    );
    const check = async (matchOn: string, keys: string[]) => {
      const started = await importOf(
        `${matchOn},title\n${keys.map((key) => `${key},New\n`).join('')}`,
        { matchOn, dryRun: 'true' },
      );
      return settled(started.json<{ id: string }>().id);
    };
    expect(
      await check(
        'code',
        items.map((item) => String(item.code)),
      ),
    ).toMatchObject({ result: { rows: 3, updated: 3, failed: 0 } });
    expect(lookups).toHaveBeenCalledTimes(1);
    lookups.mockRestore();
    // A key written otherwise than it is stored still finds its record.
    expect(await check('id', [items[0]!.id.toUpperCase()])).toMatchObject({
      result: { rows: 1, updated: 1, failed: 0 },
    });
  });

  it("names a reference by its record's key: written in exports, taken in imports", async () => {
    const suffix = randomUUID().slice(0, 6);
    const parent = await createTestItem(app, team.editor.headers, {
      title: `Parent ${suffix}`,
      code: `P-${suffix}`,
    });
    const child = await createTestItem(app, team.editor.headers, {
      title: `Child ${suffix}`,
      parentId: parent.id,
    });
    await createTestItem(app, team.other.headers, {
      title: `Theirs ${suffix}`,
      code: `O-${suffix}`,
    });

    const csv = await exportOf({ format: 'csv' });
    const [header, ...rows] = (
      await app.inject({ method: 'GET', url: local(csv.result!.url!) })
    ).body
      .replace(/^\u{feff}/u, '')
      .trim()
      .split('\r\n')
      .map((line) => line.split(','));
    const at = header!.indexOf('parentId');
    const written = rows.find((row) => row[0] === child.id)!;
    expect(written[at]).toBe(`P-${suffix}`);

    const done = await settled(
      (
        await importOf(
          `title,parentId\n` +
            `By key ${suffix},P-${suffix}\n` +
            `By id ${suffix},${parent.id as string}\n` +
            `Unknown ${suffix},NOPE-${suffix}\n` +
            // Someone else's record is not found by its key either.
            `Not readable ${suffix},O-${suffix}\n`,
        )
      ).json<{ id: string }>().id,
    );
    expect(done.result).toMatchObject({ rows: 4, imported: 2, failed: 2 });
    const children = (
      await get(`/v1/test-items?parentId=${parent.id as string}&limit=100`)
    ).json<{ items: { title: string }[] }>();
    expect(children.items.map((item) => item.title).sort()).toEqual([
      `By id ${suffix}`,
      `By key ${suffix}`,
      `Child ${suffix}`,
    ]);
    const report = (
      await app.inject({ method: 'GET', url: local(done.result!.errorsUrl!) })
    ).body;
    // CSV doubles the quotes.
    expect(report).toContain(
      `3,parentId,"No test item whose code is ""NOPE-${suffix}""."`,
    );
    expect(report).toContain(`4,parentId,`);
  });

  it('refuses only the rows with a NUL character, in a dry run as in the import', async () => {
    const suffix = randomUUID().slice(0, 6);
    // Past the first 4 KB, which must be text for the upload to be a CSV.
    const csv =
      `title,body,parentId\n` +
      `Before ${suffix},${'x'.repeat(5_000)},\n` +
      `In a text ${suffix},a\0b,\n` +
      `In a key ${suffix},,a\0b\n` +
      `After ${suffix},,\n`;
    for (const dryRun of ['true', 'false']) {
      const started = await importOf(csv, { dryRun });
      const { result } = await settled(started.json<{ id: string }>().id);
      expect(result).toMatchObject({ rows: 4, imported: 2, failed: 2 });
      expect(result).not.toHaveProperty('stopped');
      const report = await app.inject({
        method: 'GET',
        url: local(result!.errorsUrl!),
      });
      expect(report.body).toMatch(/\r\n2,body,.*\r\n3,parentId,/);
    }
    expect((await titles()).filter((title) => title.includes(suffix))).toEqual([
      `After ${suffix}`,
      `Before ${suffix}`,
    ]);
  });

  it("names a record whose code is unique within its parent by a path of keys: the parent's, then its own", async () => {
    const suffix = randomUUID().slice(0, 6);
    const { headers } = team.admin;
    for (const code of [`P-${suffix}`, `Q-${suffix}`]) {
      await createTestItem(app, headers, { title: code, code });
    }
    const stages = async (csv: string) =>
      (
        await settled(
          (await importOf(csv, { name: 'test-stages' }, headers)).json<{
            id: string;
          }>().id,
          headers,
        )
      ).result!;
    // The same code under two items: each item's own.
    expect(
      await stages(`itemId,code\nP-${suffix},OPEN\nQ-${suffix},OPEN\n`),
    ).toMatchObject({ imported: 2, failed: 0 });
    const done = await stages(
      `itemId,code,nextId\n` +
        `P-${suffix},DONE,P-${suffix}/OPEN\n` +
        `P-${suffix},LATE,Q-${suffix}/NOPE\n` +
        // The code alone names no stage: there are two OPEN.
        `P-${suffix},SOON,OPEN\n`,
    );
    expect(done).toMatchObject({ rows: 3, imported: 1, failed: 2 });
    const report = (
      await app.inject({ method: 'GET', url: local(done.errorsUrl!) })
    ).body;
    expect(report).toContain(
      `2,nextId,"No test stage whose test item code/code is ""Q-${suffix}/NOPE""."`,
    );
    expect(report).toContain(`3,nextId,`);

    const started = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers,
      payload: { name: 'test-stages', format: 'csv' },
    });
    expect(started.statusCode, started.body).toBe(202);
    const csv = await settled(started.json<{ id: string }>().id, headers);
    const [header, ...rows] = (
      await app.inject({ method: 'GET', url: local(csv.result!.url!) })
    ).body
      .replace(/^\u{feff}/u, '')
      .trim()
      .split('\r\n')
      .map((line) => line.split(','));
    const at = (name: string) => header!.indexOf(name);
    const written = rows.find((row) => row[at('code')] === 'DONE')!;
    expect(written[at('itemId')]).toBe(`P-${suffix}`);
    expect(written[at('nextId')]).toBe(`P-${suffix}/OPEN`);
  });

  it("takes a person field by a member's email or name, writes their name, and refuses one who is no member", async () => {
    const suffix = randomUUID().slice(0, 6);
    const { headers } = team.admin;
    const assignee = await member(app, team.tenantId, [], {
      email: `assignee-${suffix}@acme.dev`,
      name: `Assignee ${suffix}`,
    });
    const item = `A-${suffix}`;
    await createTestItem(app, headers, { title: item, code: item });
    const run = async (csv: string) => {
      const done = await settled(
        (await importOf(csv, { name: 'test-stages' }, headers)).json<{
          id: string;
        }>().id,
        headers,
      );
      const report = done.result!.errorsUrl
        ? (
            await app.inject({
              method: 'GET',
              url: local(done.result!.errorsUrl),
            })
          ).body
        : '';
      return { result: done.result!, report };
    };
    const { result, report } = await run(
      `itemId,code,assigneeId\n` +
        `${item},BY-EMAIL,ASSIGNEE-${suffix}@ACME.DEV\n` +
        `${item},BY-NAME,Assignee ${suffix}\n` +
        `${item},BY-KEY,user:${assignee.id}\n` +
        `${item},NOBODY,nobody-${suffix}@acme.dev\n` +
        `${item},STRANGER,user:${randomUUID()}\n`,
    );
    expect(result).toMatchObject({ rows: 5, imported: 3, failed: 2 });
    expect(report).toContain(
      `4,assigneeId,"No member whose email or name is ""nobody-${suffix}@acme.dev""`,
    );
    // A key that is no member's: the record's own write refuses it.
    expect(report).toMatch(/5,assigneeId,.*is no member of this tenant/);

    const started = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers,
      payload: { name: 'test-stages', format: 'csv' },
    });
    const csv = await settled(started.json<{ id: string }>().id, headers);
    const [header, ...rows] = (
      await app.inject({ method: 'GET', url: local(csv.result!.url!) })
    ).body
      .replace(/^\u{feff}/u, '')
      .trim()
      .split('\r\n')
      .map((line) => line.split(','));
    const at = (name: string) => header!.indexOf(name);
    const mine = rows.filter((row) => row[at('itemId')] === item);
    // Lists name and filter it as they do the owner: a person's key.
    const described = (await get('/v1/lists/TestStage', headers)).json<{
      fields: { name: string; ref?: string }[];
    }>();
    expect(described.fields.find((f) => f.name === 'assigneeId')).toMatchObject(
      {
        ref: 'principal',
      },
    );
    expect(mine.map((row) => row[at('assigneeId')])).toEqual([
      `Assignee ${suffix}`,
      `Assignee ${suffix}`,
      `Assignee ${suffix}`,
    ]);
  });

  it('names the owner and the unit in an export, not their ids', async () => {
    const { unitId, worker } = await unitWithLead(app, team);
    const item = await createTestItem(app, worker.headers, { title: 'Owned' });
    const csv = await exportOf({ format: 'csv' }, worker.headers);
    const [header, ...rows] = (
      await app.inject({ method: 'GET', url: local(csv.result!.url!) })
    ).body
      .replace(/^\u{feff}/u, '')
      .trim()
      .split('\r\n')
      .map((line) => line.split(','));
    const row = rows.find((cells) => cells[0] === item.id)!;
    expect(row[header!.indexOf('owner')]).toBe('Test User');
    // unitWithLead names its team `Team <6 characters>`.
    expect(row[header!.indexOf('unit')]).toMatch(/^Team \S{6}$/);
    expect(row[header!.indexOf('unit')]).not.toBe(unitId);
  });

  it('puts each record in the unit its row names, and says in a dry run where the caller may not create', async () => {
    const { person, unitIds } = await unitCreator(app, team, 2);
    const { unitId: other } = await unitWithLead(app, team);
    const [north, south] = unitIds;
    for (const dryRun of ['true', 'false']) {
      const started = await importOf(
        `title,unitId\nNorth,${north}\nSouth,${south}\nOther,${other}\nNone,\n`,
        { dryRun },
        person.headers,
      );
      const { result } = await settled(
        started.json<{ id: string }>().id,
        person.headers,
      );
      expect(result).toMatchObject({ rows: 4, created: 2, failed: 2 });
      const report = await app.inject({
        method: 'GET',
        url: local(result!.errorsUrl!),
      });
      expect(report.body).toMatch(/3,unitId,.*\n4,unitId,/s);
    }
    const made = async () =>
      (await get('/v1/test-items?limit=100', person.headers))
        .json<{
          items: {
            id: string;
            title: string;
            unitId: string;
            ownerId: string;
          }[];
        }>()
        .items.filter((item) => item.ownerId === `user:${person.id}`)
        .sort((a, b) => a.title.localeCompare(b.title));
    const [inNorth, inSouth] = await made();
    expect(inNorth).toMatchObject({ title: 'North', unitId: north });
    expect(inSouth).toMatchObject({ title: 'South', unitId: south });

    // A row that updates a record leaves it in its unit.
    const again = await importOf(
      `id,title,unitId\n${inNorth!.id},North again,${other}\n`,
      { matchOn: 'id' },
      team.admin.headers,
    );
    expect(
      await settled(again.json<{ id: string }>().id, team.admin.headers),
    ).toMatchObject({ result: { updated: 1, failed: 0 } });
    expect((await made())[0]).toMatchObject({
      title: 'North again',
      unitId: north,
    });
  });

  it('stops an import at the row limit, keeping and reporting what went in, and refuses what it cannot read', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => `Row ${i}`).join('\n');
    const tooMany = await settled(
      (await importOf(`title\n${rows}\n`)).json<{ id: string }>().id,
    );
    // The limit is 20 here: the first 20 are written, the 21st is the report's.
    expect(tooMany).toMatchObject({
      status: 'completed',
      result: {
        rows: 20,
        imported: 20,
        failed: 1,
        stopped: { row: 21, message: expect.stringContaining('row limit') },
      },
    });
    const report = (
      await app.inject({
        method: 'GET',
        url: local(tooMany.result!.errorsUrl!),
      })
    ).body;
    expect(report).toMatch(/^21,,.*row limit/m);

    const body = multipart(
      { name: 'test-items' },
      {
        bytes: Buffer.from([0, 1, 2, 3, 255]),
        name: 'x.bin',
        type: 'application/octet-stream',
      },
    );
    const binary = await app.inject({
      method: 'POST',
      url: '/v1/data/imports',
      headers: { ...team.editor.headers, ...body.headers },
      payload: body.payload,
    });
    expect(binary.statusCode).toBeGreaterThanOrEqual(400);
    expect(binary.statusCode).toBeLessThan(500);
  });

  it('takes a CSV as Excel saves it, and one whose first bytes end inside a character', async () => {
    const windows1252 = Buffer.from('title\nJosé Núñez\n', 'latin1');
    // The type is told from the first 4096 bytes: here, half of the é.
    const start = 'title,body\nZoë,';
    const utf8 = start.padEnd(4095 - 1, 'x') + 'é\n';
    expect(Buffer.from(utf8).subarray(4095, 4097).toString()).toBe('é');
    for (const file of [windows1252, utf8]) {
      const started = await importOf(file);
      expect(started.statusCode).toBe(202);
      expect(await settled(started.json<{ id: string }>().id)).toMatchObject({
        status: 'completed',
        result: { rows: 1, imported: 1, failed: 0 },
      });
    }
    expect(await titles()).toEqual(
      expect.arrayContaining(['José Núñez', 'Zoë']),
    );
  });

  it('gives a template to fill', async () => {
    const template = await get(
      '/v1/data/imports/test-items/template?format=csv&timezone=Asia/Manila',
    );
    expect(template.statusCode).toBe(200);
    expect(template.headers['content-disposition']).toMatch(
      /test-items-template\.csv/,
    );
    expect(template.body.replace(/^\u{feff}/u, '').split('\r\n')[0]).toMatch(
      /^title,body,publishedAt \(Asia\/Manila\),code,status/,
    );
    expect(
      (await get('/v1/data/imports/test-items/template', team.nobody.headers))
        .statusCode,
    ).toBe(404);
  });

  it('tells the starter live: export ready, progress, import finished, failed', async () => {
    const push = vi.spyOn(app.get(Realtime), 'toPrincipal');
    await createTestItem(app, team.editor.headers, { title: 'Live' });
    const exported = await exportOf({ format: 'csv' });
    expect(push).toHaveBeenCalledWith(
      expect.anything(),
      dataExportReady,
      expect.objectContaining({
        id: exported.id,
        name: 'test-items',
        rows: exported.result!.rows,
        url: expect.any(String),
      }),
    );
    expect(push).toHaveBeenCalledWith(
      expect.anything(),
      dataProgress,
      expect.objectContaining({ id: exported.id, kind: 'export' }),
    );

    const imported = await settled(
      (await importOf('title\nLive import\n')).json<{ id: string }>().id,
    );
    expect(push).toHaveBeenCalledWith(expect.anything(), dataImportFinished, {
      id: imported.id,
      name: 'test-items',
      rows: 1,
      imported: 1,
      created: 1,
      updated: 0,
      failed: 0,
    });

    const failed = await settled(
      (await importOf('title\nX\n', { matchOn: 'code' })).json<{
        id: string;
      }>().id,
    );
    expect(failed.status).toBe('failed');
    await vi.waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        expect.anything(),
        dataFailed,
        expect.objectContaining({
          id: failed.id,
          kind: 'import',
          error: expect.stringContaining('match column'),
        }),
      ),
    );
    push.mockRestore();
  });

  /** The transfer as its detail and its list item tell it. */
  async function shown(id: string, headers: Headers) {
    const detail = (await get(`/v1/data/transfers/${id}`, headers)).json<
      Transfer & { expiresAt: string }
    >();
    const listed = (await get('/v1/data/transfers?kind=export', headers))
      .json<{ items: Transfer[] }>()
      .items.find((item) => item.id === id);
    return { detail, listed };
  }

  it('gives no link to a starter who lost the right to read the record, and keeps the transfer', async () => {
    const reader = await member(app, team.tenantId, ['viewer']);
    await createTestItem(app, team.editor.headers, { title: 'Readable' });
    const exported = await exportOf({ format: 'csv' }, reader.headers);
    expect(exported.result!.url).toEqual(expect.any(String));

    await app
      .get(Tenancy)
      .run(team.tenantId, () =>
        app
          .get<Database>(getDrizzleToken())
          .delete(userRoles)
          .where(eq(userRoles.userId, reader.id)),
      );
    app.get(AccessService).invalidate(team.tenantId);

    const { detail, listed } = await shown(exported.id, reader.headers);
    for (const transfer of [detail, listed]) {
      expect(transfer).toMatchObject({
        id: exported.id,
        status: 'completed',
        result: { rows: exported.result!.rows },
      });
      expect(transfer!.result).not.toHaveProperty('url');
    }
  });

  it('gives no link once the transfer has expired, and never one that outlives it', async () => {
    await createTestItem(app, team.editor.headers, { title: 'Expiring' });
    const exported = await exportOf({ format: 'csv' });
    const { detail } = await shown(exported.id, team.editor.headers);
    const expiresAt = Date.parse(detail.expiresAt);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A minute before it ends: a link, signed for that minute only.
      vi.setSystemTime(expiresAt - 60_000);
      const { headers } = await accessTokenFor(
        app,
        team.editor.id,
        team.tenantId,
      );
      const late = (await shown(exported.id, headers)).detail;
      const signedUntil = Number(
        new URL(late.result!.url!).searchParams.get('expires'),
      );
      expect(signedUntil * 1000).toBeLessThanOrEqual(expiresAt);

      vi.setSystemTime(expiresAt + 1);
      const fresh = await accessTokenFor(app, team.editor.id, team.tenantId);
      const { detail: gone, listed } = await shown(exported.id, fresh.headers);
      for (const transfer of [gone, listed]) {
        expect(transfer).toMatchObject({
          status: 'completed',
          result: { rows: exported.result!.rows },
        });
        expect(transfer!.result).not.toHaveProperty('url');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes the tenant's transfer files past their retention, and nothing else", async () => {
    const disk = app.get(StorageDisk);
    const old = transferKey(team.tenantId, 'old.csv');
    const other = `tenants/${team.tenantId}/attachments/old.bin`;
    const fresh = transferKey(team.tenantId, 'fresh.csv');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() - TRANSFER_KEPT_MS - 60_000);
      await disk.put(old, 'old');
      await disk.put(other, 'not a transfer');
    } finally {
      vi.useRealTimers();
    }
    await disk.put(fresh, 'fresh');

    expect(await app.get(TransferFilesSweep).run()).toBeGreaterThanOrEqual(1);
    expect(await disk.exists(old)).toBe(false);
    expect(await disk.exists(fresh)).toBe(true);
    expect(await disk.exists(other)).toBe(true);
  });

  it('says in the audit log who imported while acting as someone else', async () => {
    const as = await actingAs(app, team.admin, team.editor.id);
    const started = await importOf('title\nFor support\n', {}, as);
    const { id } = started.json<{ id: string }>();
    expect(await settled(id)).toMatchObject({ result: { created: 1 } });
    const [made] = (await get('/v1/test-items?q=For%20support')).json<{
      items: { id: string }[];
    }>().items;
    const entries = await app.get(Tenancy).run(team.tenantId, () =>
      app
        .get<Database>(getDrizzleToken())
        .select({
          action: auditLog.action,
          actor: auditLog.actor,
          actorLabel: auditLog.actorLabel,
        })
        .from(auditLog)
        .where(inArray(auditLog.targetId, [id, made!.id]))
        .orderBy(asc(auditLog.id)),
    );
    expect(entries).toEqual(
      ['data.import-started', 'testItem.created', 'data.imported'].map(
        (action) => ({
          action,
          actor: `user:${team.editor.id}`,
          actorLabel: `${team.admin.email} as ${team.editor.email}`,
        }),
      ),
    );
  });

  describe('an import that breaks part-way', () => {
    const gone = new Error('Connection terminated unexpectedly');
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const allowRows = (maxRows: number) =>
      vi
        .spyOn(app.get(ImportLimits), 'for')
        .mockResolvedValue({ maxBytes: 1_000_000, maxRows });

    /** Starts an import of `count` rows titled `<name> 1`, `<name> 2`…, and its file. */
    const start = async (name: string, count: number) => {
      const file = ['title']
        .concat(Array.from({ length: count }, (_, i) => `${name} ${i + 1}`))
        .join('\n');
      const started = await importOf(file);
      expect(started.statusCode).toBe(202);
      return { id: started.json<{ id: string }>().id, file };
    };

    /** How many records there are of that name. */
    const saved = (name: string) =>
      app.get(Tenancy).run(team.tenantId, async () => {
        const rows = await app
          .get<Database>(getDrizzleToken())
          .select({ id: testItems.id })
          .from(testItems)
          .where(like(testItems.title, `${name} %`));
        return rows.length;
      });

    it('says how many rows are in and from which one to go on', async () => {
      allowRows(1_000);
      const push = vi.spyOn(app.get(Realtime), 'toPrincipal');
      // A row that fails as no refusal does, in the second group of 200.
      const { store } = app.get(Records).of('TestItem');
      const create = store.create.bind(store);
      vi.spyOn(store, 'create').mockImplementation((by, values, options) =>
        (values as { title?: string }).title === 'Part 203'
          ? Promise.reject(gone)
          : create(by, values, options),
      );
      const broken = await settled((await start('Part', 210)).id);
      const counts = {
        rows: 200,
        imported: 200,
        created: 200,
        updated: 0,
        failed: 1,
        stopped: {
          row: 201,
          message: expect.stringContaining('as far as row 203'),
        },
      };
      expect(broken).toMatchObject({ status: 'completed', result: counts });
      expect(await saved('Part')).toBe(200);
      expect(push).toHaveBeenCalledWith(expect.anything(), dataImportFinished, {
        id: broken.id,
        name: 'test-items',
        ...counts,
      });
      const report = await app.inject({
        method: 'GET',
        url: local(broken.result!.errorsUrl!),
      });
      expect(report.body).toMatch(
        /^201,,.*from row 201 on are left.*Row 1 is the first under the header/m,
      );
    });

    it('keeps what a cancelled one had saved, and says from which row to go on', async () => {
      allowRows(1_000);
      // Cancelled while the second group of 200 is written: that group is
      // saved whole, the third never is.
      let started!: Promise<{ id: string }>;
      const { store } = app.get(Records).of('TestItem');
      const create = store.create.bind(store);
      vi.spyOn(store, 'create').mockImplementation(
        async (by, values, options) => {
          if ((values as { title?: string }).title === 'Halted 203') {
            expect((await cancel((await started).id)).statusCode).toBe(200);
          }
          return create(by, values, options);
        },
      );
      started = start('Halted', 410);
      const { id } = await started;
      expect(await settled(id)).toMatchObject({
        status: 'completed',
        result: {
          imported: 400,
          stopped: {
            row: 401,
            message: expect.stringMatching(
              /^You cancelled it\. .*from row 401 on are left to import/,
            ),
          },
        },
      });
      expect(await saved('Halted')).toBe(400);
      expect(await audited(id)).toEqual([
        'data.import-started',
        'data.import-cancelled',
        'data.imported',
      ]);
    });

    it('says from which row to go on when its file cannot be read to the end', async () => {
      allowRows(1_000);
      const disk = app.get(StorageDisk);
      const get = disk.get.bind(disk);
      vi.spyOn(disk, 'get').mockImplementationOnce(async (key) => {
        const file = await get(key);
        const cut = async function* () {
          yield* file.body;
          throw gone;
        };
        return { ...file, body: Readable.from(cut()) };
      });
      const broken = await settled((await start('Cut', 210)).id);
      expect(broken).toMatchObject({
        status: 'completed',
        result: { created: 200, stopped: { row: 201 } },
      });
      expect(await saved('Cut')).toBe(200);
    });

    it('stops after too many errors at the first row it did not save', async () => {
      allowRows(20_000);
      await createTestItem(app, team.editor.headers, {
        title: 'Has the code',
        code: 'TOO-MANY',
      });
      const file = [
        'title,code',
        // No title: 10,000 refused rows, as many as a report holds.
        ...Array.from({ length: 10_000 }, () => ',X'),
        // Then a group of 200 whose first the store refuses: the rest is saved.
        'Taken,TOO-MANY',
        ...Array.from({ length: 199 }, (_, i) => `Many ${i},`),
        'Unread,',
      ].join('\n');
      const started = await importOf(file);
      expect(await settled(started.json<{ id: string }>().id)).toMatchObject({
        status: 'completed',
        result: { rows: 10_200, created: 199, stopped: { row: 10_201 } },
      });
      expect(await saved('Many')).toBe(199);
    });

    it('fails with what it had saved when it cannot write its report', async () => {
      // The database goes away after the last row: no audit entry, no event of its end.
      vi.spyOn(app.get(AuditService), 'record').mockImplementation(
        (_by, entry) =>
          entry.action === 'data.imported'
            ? Promise.reject(gone)
            : Promise.resolve(),
      );
      vi.spyOn(app.get(Events), 'publish').mockImplementation((event) =>
        (event as unknown) === transferFinished
          ? Promise.reject(gone)
          : Promise.resolve(undefined),
      );
      const push = vi.spyOn(app.get(Realtime), 'toPrincipal');
      const started = await importOf('title,code\nGone 1,\n,X\nGone 3,\n');
      const failed = await settled(started.json<{ id: string }>().id);
      const error = expect.stringMatching(
        /up to row 3 are done: 2 created, 1 refused\..*Row 1 is the first under the header/,
      );
      expect(failed).toMatchObject({ status: 'failed', error });
      await vi.waitFor(() =>
        expect(push).toHaveBeenCalledWith(expect.anything(), dataFailed, {
          id: failed.id,
          name: 'test-items',
          kind: 'import',
          error,
        }),
      );
    });

    it('says what it had saved when its worker was lost, and saves nothing twice when run again', async () => {
      const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
      const { id, file } = await start('Lost', 3);
      await settled(id);
      // As a worker lost before the end leaves it: the upload still there,
      // the job failed by the next worker (BullMQ's mark of a stalled job).
      const job = (await queue.getJob(id))!;
      await app
        .get(StorageDisk)
        .put((job.data as { key: string }).key, Buffer.from(file));
      const redis = await queue.getBackend().client;
      await redis.hset(queue.toKey(id), {
        defa: 'job stalled more than allowable limit',
      });
      await job.retry('completed');
      const done = 'up to row 3 are done: 3 created, 0 refused.';
      expect(await settled(id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining(done),
      });

      // An operator puts the failed jobs back.
      await job.retry('failed');
      expect(await settled(id)).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(/not run again.*up to row 3 are done/),
      });
      expect(await saved('Lost')).toBe(3);
    });

    it('writes no row again when a commit failed, and says which rows are in doubt', async () => {
      const { store } = app.get(Records).of('TestItem');
      const create = vi.spyOn(store, 'create');
      const host = app.get(TransactionHost);
      const run = host.withTransaction.bind(host) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      vi.spyOn(host, 'withTransaction').mockImplementation(
        async (...args: unknown[]) => {
          const before = create.mock.calls.length;
          const result = await run(...args);
          // The rows' own transaction: in, but the answer never came.
          if (create.mock.calls.length === before + 2) throw gone;
          return result as never;
        },
      );
      const failed = await settled((await start('Doubt', 2)).id);
      expect(failed).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('Rows 1 to 2 were being saved'),
      });
      expect(await saved('Doubt')).toBe(2);
    });

    it('saves nothing more once another worker gave it up as lost', async () => {
      vi.spyOn(Job.prototype, 'extendLock').mockResolvedValue(0);
      const failed = await settled((await start('Late', 2)).id);
      expect(failed.status).toBe('failed');
      expect(await saved('Late')).toBe(0);
    });

    it('leaves the file of a check to the worker that took it over', async () => {
      const queue = app.get<Queue>(getQueueToken(DATA_TRANSFERS));
      const stored = async (started: Awaited<ReturnType<typeof importOf>>) => {
        const { id } = started.json<{ id: string }>();
        await settled(id);
        const job = (await queue.getJob(id))!;
        return app.get(StorageDisk).exists((job.data as { key: string }).key);
      };
      const check = () => importOf('title\nChecked\n', { dryRun: 'true' });
      expect(await stored(await check())).toBe(false);
      vi.spyOn(Job.prototype, 'extendLock').mockResolvedValue(0);
      expect(await stored(await check())).toBe(true);
    });
  });
});
