import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Policy } from '@nestjs/authorization';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { readXlsx, Workbook, writeXlsx } from 'turbosheet';
import { member } from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import {
  type Headers,
  recordsTenant,
  testItemModules,
  unitWithLead,
} from '../../../test/records.js';
import { TEST_NOTE } from '../../../test/fixtures/notes/test-note.record.js';
import { testNotes } from '../../../test/fixtures/notes/test-notes.tables.js';
import { TestNotesModule } from '../../../test/fixtures/notes/test-notes.module.js';
import { TEST_STAGE } from '../../../test/fixtures/stages/test-stage.record.js';
import { testStages } from '../../../test/fixtures/stages/test-stages.tables.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItems } from '../../../test/fixtures/test-items/test-items.tables.js';
import { testItemsModule } from '../../../test/fixtures/test-items/test-items.module.js';
import type { Database } from '../../core/database/database.js';
import { SharedLocksModule } from '../../core/locks/locks.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { PeopleModule } from '../people/people.module.js';
import { field, type Referenced } from '../fields/field.js';
import { defineRecord, recordTable } from '../records/record.js';
import { recordTableOf } from '../records/record-relations.js';
import { recordList } from '../records/record.list.js';
import { recordPermissions } from '../records/record.permissions.js';
import { RecordPolicy } from '../records/record.policy.js';
import { recordSchemas } from '../records/record.schemas.js';
import { RecordsModule } from '../records/records.module.js';
import { Records } from '../records/records.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { DataTransferModule } from './data-transfer.module.js';
import { DATA_TRANSFERS } from './data-transfer.service.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    // These tests start more in a minute than one person may.
    RATE_LIMIT_MULTIPLIER: '10',
    IMPORT_MAX_ROWS: '20',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-child-transfer-${process.pid}-${Date.now()}`,
  });
});

@Policy()
class EmbeddedStagePolicy extends RecordPolicy {}

@Module({
  imports: [
    AccessModule.forFeature(recordPermissions(TEST_STAGE, testStages)),
    RecordsModule.forFeature(TEST_STAGE, {
      table: testStages,
      list: recordList(TEST_STAGE, testStages),
      schemas: recordSchemas(TEST_STAGE),
      policy: EmbeddedStagePolicy,
    }),
    DataTransferModule.forRecord(TEST_STAGE, {
      embedIn: { field: 'itemId', prefix: 'stages' },
    }),
  ],
  providers: [EmbeddedStagePolicy],
})
class EmbeddedStagesModule {}

@Module({
  imports: [
    TestNotesModule,
    DataTransferModule.forRecord(TEST_NOTE, {
      embedIn: { field: 'itemId', prefix: 'notes' },
    }),
  ],
})
class EmbeddedNotesModule {}

/** Parts of a test item, each in the unit its row names: test items too, for a table that has units. */
const TEST_PART = defineRecord({
  subject: 'TestPart',
  path: 'test-parts',
  noun: 'test part',
  table: 'test_record_items',
  softDelete: true,
  unit: 'fromRequest',
  grants: 'none',
  fields: {
    parentId: field.ref((): Referenced => recordTableOf(TEST_ITEM)),
    code: field.string().unique({ within: 'parentId' }),
    title: field.string(),
  },
});
const testParts = recordTable(TEST_PART);

@Policy()
class TestPartPolicy extends RecordPolicy {}

@Module({
  imports: [
    AccessModule.forFeature(recordPermissions(TEST_PART, testParts)),
    RecordsModule.forFeature(TEST_PART, {
      table: testParts,
      list: recordList(TEST_PART, testParts),
      schemas: recordSchemas(TEST_PART),
      policy: TestPartPolicy,
    }),
    DataTransferModule.forRecord(TEST_PART, {
      embedIn: { field: 'parentId', prefix: 'parts' },
    }),
  ],
  providers: [TestPartPolicy],
})
class EmbeddedPartsModule {}

const local = (url: string) => {
  const { pathname, search } = new URL(url);
  return pathname + search;
};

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

function xlsxBuffer(rows: (string | number | boolean | null)[][]): Buffer {
  const wb = new Workbook();
  const ws = wb.addWorksheet('Data');
  for (const row of rows) ws.addRow(row);
  const bytes = writeXlsx(wb);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

type Transfer = {
  id: string;
  status: string;
  error?: string;
  result?: {
    rows: number;
    url?: string;
    imported?: number;
    childrenImported?: number;
    failed?: number;
    dryRun?: boolean;
    errorsUrl?: string;
    stopped?: { row: number; message: string };
  };
};

describe('embedded child table data transfer (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;
  let fullEditor: { id: string; email: string; headers: Headers };

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      StorageModule,
      SharedLocksModule,
      PeopleModule,
      testItemsModule({
        imports: [
          DataTransferModule.forRecord(TEST_ITEM),
          EmbeddedStagesModule,
          EmbeddedNotesModule,
          EmbeddedPartsModule,
        ],
      }),
    );
    team = await recordsTenant(app);

    const roleRes = await app.inject({
      method: 'POST',
      url: '/v1/access/roles',
      headers: team.admin.headers,
      payload: {
        name: `ChildTransferEditor-${randomUUID().slice(0, 6)}`,
        permissions: ['TestItem', 'TestStage', 'TestNote'].flatMap((subject) =>
          ['create', 'read', 'update', 'delete'].map((action) => ({
            subject,
            action,
            conditions: [],
            fields: [],
          })),
        ),
      },
    });
    expect(roleRes.statusCode).toBe(201);
    fullEditor = await member(
      app,
      team.tenantId,
      [roleRes.json<{ id: string }>().id],
      {
        name: `Child Editor ${randomUUID().slice(0, 6)}`,
      },
    );
  });

  afterAll(async () => {
    await app
      ?.get<Queue>(getQueueToken(DATA_TRANSFERS))
      .obliterate({ force: true });
    await app?.close();
  });

  const db = () => app.get<Database>(getDrizzleToken());

  const get = (url: string, headers: Headers = fullEditor.headers) =>
    app.inject({ method: 'GET', url, headers });

  async function settled(id: string, headers: Headers = fullEditor.headers) {
    for (let tries = 0; tries < 400; tries++) {
      const transfer = (
        await get(`/v1/data/transfers/${id}`, headers)
      ).json<Transfer>();
      if (['completed', 'failed'].includes(transfer.status)) return transfer;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Transfer ${id} did not settle`);
  }

  async function runExport(payload: object, headers = fullEditor.headers) {
    const started = await app.inject({
      method: 'POST',
      url: '/v1/data/exports',
      headers,
      payload: { name: 'test-items', ...payload },
    });
    expect(started.statusCode).toBe(202);
    return settled(started.json<{ id: string }>().id, headers);
  }

  async function runImport(
    file: { bytes: Buffer | string; name: string; type: string },
    fields: Record<string, string> = {},
    headers = fullEditor.headers,
  ) {
    const body = multipart({ name: 'test-items', ...fields }, file);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/data/imports',
      headers: { ...headers, ...body.headers },
      payload: body.payload,
    });
    expect(res.statusCode).toBe(202);
    return settled(res.json<{ id: string }>().id, headers);
  }

  async function importCsv(
    csv: string,
    fields: Record<string, string> = {},
    headers = fullEditor.headers,
  ) {
    return runImport(
      { bytes: csv, name: 'items.csv', type: 'text/csv' },
      fields,
      headers,
    );
  }

  async function importXlsx(
    rows: (string | number | boolean | null)[][],
    fields: Record<string, string> = {},
    headers = fullEditor.headers,
  ) {
    return runImport(
      {
        bytes: xlsxBuffer(rows),
        name: 'items.xlsx',
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      fields,
      headers,
    );
  }

  async function resetTables() {
    await app.get(Tenancy).run(team.tenantId, async () => {
      await db().delete(testNotes);
      await db().delete(testStages);
      await db().delete(testItems);
    });
  }

  async function snapshotFor(code: string) {
    return app.get(Tenancy).run(team.tenantId, async () => {
      const [item] = await db()
        .select()
        .from(testItems)
        .where(eq(testItems.code, code));
      if (!item) return undefined;
      const stages = await db()
        .select()
        .from(testStages)
        .where(eq(testStages.itemId, item.id));
      const notes = await db()
        .select()
        .from(testNotes)
        .where(eq(testNotes.itemId, item.id));
      return {
        item,
        stages: stages.sort((a, b) => a.code.localeCompare(b.code)),
        notes: notes.sort((a, b) => a.body.localeCompare(b.body)),
      };
    });
  }

  it('exposes authorized embedded child columns in catalog and Excel/CSV templates', async () => {
    const fullCat = (await get('/v1/data', fullEditor.headers)).json<{
      exports: {
        name: string;
        columns: string[];
        children?: { prefix: string; name: string }[];
      }[];
      imports: {
        name: string;
        columns: { name: string }[];
        children?: { prefix: string; name: string }[];
      }[];
    }>();
    const expFull = fullCat.exports.find((e) => e.name === 'test-items')!;
    expect(expFull.children).toEqual([
      { prefix: 'stages', name: 'test-stages' },
      { prefix: 'notes', name: 'test-notes' },
    ]);
    expect(expFull.columns).toEqual(
      expect.arrayContaining([
        'stages.code',
        'stages.assigneeId',
        'notes.body',
      ]),
    );
    expect(expFull.columns).not.toContain('stages.itemId');
    expect(expFull.columns).not.toContain('notes.itemId');

    const impFull = fullCat.imports.find((i) => i.name === 'test-items')!;
    expect(impFull.children).toEqual([
      { prefix: 'stages', name: 'test-stages' },
      { prefix: 'notes', name: 'test-notes' },
    ]);
    const fullImpNames = impFull.columns.map((c) => c.name);
    expect(fullImpNames).toEqual(
      expect.arrayContaining([
        'title',
        'stages.code',
        'stages.assigneeId',
        'notes.body',
      ]),
    );
    expect(fullImpNames).not.toContain('stages.itemId');
    expect(fullImpNames).not.toContain('notes.itemId');

    // `team.editor` lacks TestNote:create -> notes.* absent in import catalog, but present in export via readThrough.
    const edCat = (await get('/v1/data', team.editor.headers)).json<{
      exports: { name: string; columns: string[] }[];
      imports: { name: string; columns: { name: string }[] }[];
    }>();
    expect(
      edCat.exports.find((e) => e.name === 'test-items')!.columns,
    ).toContain('notes.body');
    expect(
      edCat.imports
        .find((i) => i.name === 'test-items')!
        .columns.map((c) => c.name),
    ).not.toContain('notes.body');

    const xlsxRes = await get(
      '/v1/data/imports/test-items/template?format=xlsx',
      fullEditor.headers,
    );
    expect(xlsxRes.statusCode).toBe(200);
    const wb = readXlsx(xlsxRes.rawPayload);
    const dataSheet = wb.getWorksheet('Data')!;
    const headers = (dataSheet.getRow(1).values as unknown[]).slice(1);
    const codeColIdx = headers.indexOf('stages.code') + 1;
    expect(codeColIdx).toBeGreaterThan(0);
    expect(dataSheet.getColumn(codeColIdx).style?.numFmt).toBe('@');
    // Row 2 has parent + child examples; row 3 is continuation row with blank parent & child example.
    expect(dataSheet.rowCount).toBe(3);
    expect(dataSheet.getValue('A3')).toBe('');
    expect(dataSheet.getCell(3, codeColIdx).value).toBeTruthy();
  });

  it('imports CSV and XLSX with blank continuation, repeated-key continuation, vertical packing, and symmetric export round-trip', async () => {
    await resetTables();

    const csv = [
      'code,title,stages.code,stages.assigneeId,notes.body',
      `P-1,Item One,S-1,${fullEditor.email},First note`,
      ',,S-2,,Second note',
      `P-1,Item One,S-3,,`,
      `P-2,Item Two,OPEN,,Solo note`,
    ].join('\r\n');

    const imported = await importCsv(csv);
    expect(imported).toMatchObject({
      status: 'completed',
      result: { rows: 4, imported: 2, childrenImported: 7, failed: 0 },
    });

    const p1 = (await snapshotFor('P-1'))!;
    expect(p1.item.title).toBe('Item One');
    expect(p1.stages.map((s) => s.code)).toEqual(['S-1', 'S-2', 'S-3']);
    expect(p1.notes.map((n) => n.body)).toEqual(['First note', 'Second note']);
    expect((await snapshotFor('P-2'))!.stages.map((s) => s.code)).toEqual([
      'OPEN',
    ]);

    // Symmetric export with includeChildren (default true): 3 packed rows for P-1 + 1 for P-2.
    const exported = await runExport({ format: 'xlsx', sort: 'code' });
    expect(exported).toMatchObject({
      status: 'completed',
      result: { rows: 4 },
    });
    const fileRes = await app.inject({
      method: 'GET',
      url: local(exported.result!.url!),
    });
    const wb = readXlsx(fileRes.rawPayload);
    const sheet = wb.worksheets[0]!;
    expect(sheet.rowCount).toBe(5);
    const hdrs = (sheet.getRow(1).values as unknown[]).slice(1) as string[];
    const titleCol = hdrs.indexOf('title') + 1;
    const stageCol = hdrs.indexOf('stages.code') + 1;
    const noteCol = hdrs.indexOf('notes.body') + 1;
    expect(sheet.getCell(2, titleCol).value).toBe('Item One');
    expect(sheet.getCell(3, titleCol).value).toBeNull();
    expect(sheet.getCell(4, titleCol).value).toBeNull();
    expect(sheet.getCell(4, stageCol).value).toBe('S-3');
    expect(sheet.getCell(4, noteCol).value).toBeNull();

    // Re-importing exported .xlsx directly with matchOn=code works cleanly.
    const reimported = await runImport(
      {
        bytes: fileRes.rawPayload,
        name: 'roundtrip.xlsx',
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      { matchOn: 'code' },
    );
    expect(reimported).toMatchObject({
      status: 'completed',
      result: { imported: 2, failed: 0 },
    });

    // Export with includeChildren=false emits only parent rows and omits child columns.
    const flatExport = await runExport({
      format: 'csv',
      includeChildren: false,
    });
    expect(flatExport).toMatchObject({
      status: 'completed',
      result: { rows: 2 },
    });
    const flatCsv = (
      await app.inject({ method: 'GET', url: local(flatExport.result!.url!) })
    ).body;
    expect(flatCsv.split('\r\n')[0]).not.toContain('stages.code');
  });

  it('supports matchOn childMode merge vs replace and rejects non-contiguous duplicates and parent field conflicts', async () => {
    await resetTables();

    await importXlsx([
      ['code', 'title', 'stages.code', 'stages.assigneeId', 'notes.body'],
      ['M-1', 'Base Item', 'A', fullEditor.email, 'Note 1'],
      ['', '', 'B', '', 'Note 2'],
    ]);
    const before = (await snapshotFor('M-1'))!;
    const stageAId = before.stages.find((s) => s.code === 'A')!.id;

    // 1. All-blank child cells preserve existing children even in replace mode.
    const blankChildren = await importCsv(
      'code,title,stages.code\r\nM-1,Base Item Renamed,\r\n',
      { matchOn: 'code', childMode: 'replace' },
    );
    expect(blankChildren.result).toMatchObject({ imported: 1, failed: 0 });
    const afterRename = (await snapshotFor('M-1'))!;
    expect(afterRename.item.title).toBe('Base Item Renamed');
    expect(afterRename.stages.map((s) => s.code)).toEqual(['A', 'B']);
    expect(afterRename.notes.map((n) => n.body)).toEqual(['Note 1', 'Note 2']);

    // 2. Default merge mode upserts A (preserving UUID), appends C, keeps B.
    const merged = await importCsv(
      ['code,stages.code,stages.assigneeId', `M-1,A,`, `,C,`].join('\r\n'),
      { matchOn: 'code' },
    );
    expect(merged.result).toMatchObject({ imported: 1, failed: 0 });
    const afterMerge = (await snapshotFor('M-1'))!;
    expect(afterMerge.stages.find((s) => s.code === 'A')!.id).toBe(stageAId);
    expect(afterMerge.stages.map((s) => s.code)).toEqual(['A', 'B', 'C']);

    // 3. Replace mode diffs stages by code (keeps stageAId, deletes B & C, adds D) & replaces non-keyed notes.
    const replaced = await importCsv(
      ['code,stages.code,notes.body', 'M-1,A,Replaced note', ',D,'].join(
        '\r\n',
      ),
      { matchOn: 'code', childMode: 'replace' },
    );
    expect(replaced.result).toMatchObject({ imported: 1, failed: 0 });
    const afterReplace = (await snapshotFor('M-1'))!;
    expect(afterReplace.stages.map((s) => s.code)).toEqual(['A', 'D']);
    expect(afterReplace.stages.find((s) => s.code === 'A')!.id).toBe(stageAId);
    expect(afterReplace.notes.map((n) => n.body)).toEqual(['Replaced note']);

    // 4. Conflicting parent field on repeated contiguous key + non-contiguous repeat.
    const badRes = await importCsv(
      [
        'code,title,stages.code',
        'M-1,One,X',
        'M-1,Conflicting Title,Y',
        'M-2,Other,Z',
        'M-1,One,W',
      ].join('\r\n'),
      { matchOn: 'code' },
    );
    expect(badRes.result!.failed).toBeGreaterThanOrEqual(2);
    const errCsv = (
      await app.inject({ method: 'GET', url: local(badRes.result!.errorsUrl!) })
    ).body;
    expect(errCsv).toMatch(/^2,title,Conflicts/m);
    expect(errCsv).toMatch(/^4,code,.*repeated/m);
  });

  it('rolls back the entire parent group atomically on child errors and honors permissions and dryRun', async () => {
    await resetTables();

    // 1. Atomic rollback: row 2 has an unknown member in stages.assigneeId; row 3 starts a valid parent.
    const res = await importCsv(
      [
        'code,title,stages.code,stages.assigneeId',
        'BAD-1,Bad Parent,S-1,',
        ',,S-2,no-such-user@example.com',
        'GOOD-1,Good Parent,S-1,',
      ].join('\r\n'),
    );
    expect(res).toMatchObject({
      status: 'completed',
      result: { imported: 1, failed: 1 },
    });
    expect(await snapshotFor('BAD-1')).toBeUndefined();
    expect(await snapshotFor('GOOD-1')).toBeDefined();
    const errCsv = (
      await app.inject({ method: 'GET', url: local(res.result!.errorsUrl!) })
    ).body;
    expect(errCsv).toMatch(/^2,stages\.assigneeId,/m);

    // 2. Permission boundary: `team.editor` lacks TestNote:create.
    const denied = await importCsv(
      'code,title,notes.body\r\nDENY-1,No Note,Secret\r\n',
      {},
      team.editor.headers,
    );
    expect(denied.result).toMatchObject({ imported: 0, failed: 1 });
    expect(await snapshotFor('DENY-1')).toBeUndefined();
    const deniedErr = (
      await app.inject({ method: 'GET', url: local(denied.result!.errorsUrl!) })
    ).body;
    expect(deniedErr).toMatch(/^1,notes\.body,You may not set this field\./m);

    // 3. Dry run validates duplicate within-parent keys without writing.
    const dry = await importCsv(
      [
        'code,title,stages.code',
        'DRY-OK,Dry OK,A',
        ',,B',
        'DRY-DUP,Dry Dup,A',
        ',,A',
      ].join('\r\n'),
      { dryRun: 'true' },
    );
    expect(dry.result).toMatchObject({
      imported: 1,
      failed: 1,
      dryRun: true,
    });
    expect(await snapshotFor('DRY-OK')).toBeUndefined();
    expect(await snapshotFor('DRY-DUP')).toBeUndefined();
    const dryErr = (
      await app.inject({ method: 'GET', url: local(dry.result!.errorsUrl!) })
    ).body;
    expect(dryErr).toMatch(/^4,stages\.code,Duplicate code/m);
  });

  it('puts each child in the unit its row names, else its parent’s, and says in a dry run where the caller may not create', async () => {
    await resetTables();
    // Their two units and one of others: they may create parts in theirs only.
    const role = await app.inject({
      method: 'POST',
      url: '/v1/access/roles',
      headers: team.admin.headers,
      payload: {
        name: `Parts ${randomUUID().slice(0, 6)}`,
        permissions: [
          {
            subject: 'TestPart',
            action: 'create',
            conditions: [{ key: 'inMyUnits' }],
          },
          ...[
            'TestPart.read',
            'TestPart.update',
            'TestPart.delete',
            'TestItem.create',
            'TestItem.read',
            'TestItem.update',
          ].map((granted) => ({
            subject: granted.split('.')[0],
            action: granted.split('.')[1],
            conditions: [],
          })),
        ],
      },
    });
    expect(role.statusCode, role.body).toBe(201);
    const person = await member(app, team.tenantId, [
      role.json<{ id: string }>().id,
    ]);
    const [north, south, other] = [
      (await unitWithLead(app, team)).unitId,
      (await unitWithLead(app, team)).unitId,
      (await unitWithLead(app, team)).unitId,
    ];
    for (const unitId of [north, south]) {
      const added = await app.inject({
        method: 'POST',
        url: `/v1/access/organizational-units/${unitId}/members`,
        headers: team.admin.headers,
        payload: { userId: person.id, role: 'member' },
      });
      expect(added.statusCode, added.body).toBeLessThan(300);
    }
    const unitsOf = (code: string) =>
      app.get(Tenancy).run(team.tenantId, async () => {
        const [item] = await db()
          .select()
          .from(testItems)
          .where(eq(testItems.code, code));
        const parts = await db()
          .select()
          .from(testItems)
          .where(eq(testItems.parentId, item!.id));
        return Object.fromEntries(
          parts.map((part) => [part.code, part.unitId]),
        );
      });
    const both = async (
      rows: string[],
      fields: Record<string, string> = {},
    ) => {
      const seen = [];
      for (const dryRun of ['true', 'false']) {
        const { result } = await importCsv(
          rows.join('\n'),
          { ...fields, dryRun },
          person.headers,
        );
        const report = result!.errorsUrl
          ? (await app.inject({ method: 'GET', url: local(result!.errorsUrl) }))
              .body
          : '';
        seen.push({
          written: [result!.imported, result!.childrenImported],
          refused: report
            .split('\r\n')
            .slice(1)
            .filter(Boolean)
            .map((line) => line.split(',').slice(0, 2).join(' '))
            .sort(),
        });
      }
      return seen;
    };

    const created = await both([
      'code,title,unitId,parts.code,parts.title,parts.unitId',
      `U-1,One,${north},A1,Part,`,
      `,,,B1,Part,${south}`,
      `U-2,Two,${north},A2,Part,${other}`,
      `U-3,Three,${other},A3,Part,`,
      // One parent in two units: named again, or on the child's row alone.
      `U-4,Four,${north},A4,Part,`,
      `U-4,Four,${south},B4,Part,`,
      `U-5,Five,${north},A5,Part,`,
      `,,${south},B5,Part,`,
    ]);
    const expected = {
      written: [1, 2],
      refused: ['3 parts.unitId', '4 parts.unitId', '6 unitId', '8 unitId'],
    };
    expect(created).toEqual([expected, expected]);
    expect(await unitsOf('U-1')).toEqual({ A1: north, B1: south });

    // With a match key: a part it finds stays where it is, a new one goes where its row says.
    const matched = await both(
      [
        'code,parts.code,parts.title,parts.unitId',
        `U-1,A1,Part again,${south}`,
        `,C1,Part,${south}`,
      ],
      { matchOn: 'code' },
    );
    expect(matched).toEqual(Array(2).fill({ written: [1, 2], refused: [] }));
    expect(await unitsOf('U-1')).toEqual({ A1: north, B1: south, C1: south });
    const elsewhere = await both(
      ['code,parts.code,parts.title,parts.unitId', `U-1,D1,Part,${other}`],
      { matchOn: 'code' },
    );
    expect(elsewhere).toEqual(
      Array(2).fill({ written: [0, 0], refused: ['1 parts.unitId'] }),
    );

    // A part it would remove, under a legal hold.
    const [part] = await app
      .get(Tenancy)
      .run(team.tenantId, () =>
        db().select().from(testItems).where(eq(testItems.code, 'C1')),
      );
    const hold = await app.inject({
      method: 'POST',
      url: '/v1/legal-holds',
      headers: team.admin.headers,
      payload: { subject: 'TestPart', recordId: part!.id, reason: 'Matter 42' },
    });
    expect(hold.statusCode, hold.body).toBe(201);
    const held = await both(['code,parts.code,parts.title', 'U-1,A1,Part'], {
      matchOn: 'code',
      childMode: 'replace',
    });
    expect(held).toEqual(
      Array(2).fill({ written: [0, 0], refused: ['1 parts'] }),
    );
  });

  it('refuses a parent group straddling IMPORT_MAX_ROWS instead of partially committing it', async () => {
    await resetTables();

    // IMPORT_MAX_ROWS is 20: create 9 complete 2-row parents (rows 1..18),
    // then 1 parent starting at row 19 whose 3rd child row lands on row 21.
    const lines = ['code,title,stages.code'];
    for (let i = 1; i <= 9; i++) {
      lines.push(`G-${i},Item ${i},S-1`);
      lines.push(`, ,S-2`);
    }
    lines.push('G-10,Straddler,S-1');
    lines.push(',,S-2');
    lines.push(',,S-3');

    const capped = await importCsv(lines.join('\r\n'));
    expect(capped).toMatchObject({
      status: 'completed',
      result: { rows: 20, imported: 9 },
    });
    expect(await snapshotFor('G-9')).toBeDefined();
    expect(await snapshotFor('G-10')).toBeUndefined();
    const capErr = (
      await app.inject({ method: 'GET', url: local(capped.result!.errorsUrl!) })
    ).body;
    expect(capErr).toMatch(/^19,,.*20 row limit/m);
    expect(capErr).toMatch(/^21,,.*20 row limit/m);
  });

  it('goes on after the last child row of what it saved when it breaks', async () => {
    await resetTables();
    const { store } = app.get(Records).of('TestItem');
    const create = store.create.bind(store);
    vi.spyOn(store, 'create').mockImplementation((by, values, options) =>
      (values as { title?: string }).title === 'Broken'
        ? Promise.reject(new Error('Connection terminated unexpectedly'))
        : create(by, values, options),
    );
    const broken = await importCsv(
      [
        'code,title,stages.code',
        'ONE,First,S-1',
        'TWO,Second,S-1',
        // Refused by the unique code: each parent is then written alone.
        'ONE,Taken,S-1',
        'FOUR,Fourth,S-1',
        ',,S-2',
        'FIVE,Broken,S-1',
      ].join('\r\n'),
    );
    vi.restoreAllMocks();
    expect(broken).toMatchObject({
      status: 'completed',
      result: { rows: 5, imported: 3, childrenImported: 4, failed: 2 },
    });
    expect(broken.result?.stopped?.row).toBe(6);
  });

  it('expands multi-column mappings and childDelimiter for single-field child tables', async () => {
    await resetTables();

    const multiMapping = {
      note_1: 'notes.body',
      note_2: 'notes.body',
      note_3: 'notes.body',
    };
    const saveMappingRes = await app.inject({
      method: 'POST',
      url: '/v1/data/imports/test-items/mappings',
      headers: fullEditor.headers,
      payload: { name: 'Multi note columns', mapping: multiMapping },
    });
    expect(saveMappingRes.statusCode).toBe(201);

    const csvMulti = [
      'code,title,note_1,note_2,note_3',
      'SH-1,Wide CSV,Alpha,Beta,',
    ].join('\r\n');
    const multiCsvRes = await importCsv(csvMulti, {
      mapping: JSON.stringify(multiMapping),
    });
    expect(multiCsvRes).toMatchObject({
      status: 'completed',
      result: { imported: 1, childrenImported: 2, failed: 0 },
    });
    expect((await snapshotFor('SH-1'))!.notes.map((n) => n.body)).toEqual([
      'Alpha',
      'Beta',
    ]);

    const multiXlsxRes = await importXlsx(
      [
        ['code', 'title', 'note_1', 'note_2', 'note_3'],
        ['SH-2', 'Wide XLSX', 'Gamma', '', 'Delta'],
      ],
      { mapping: JSON.stringify(multiMapping) },
    );
    expect(multiXlsxRes).toMatchObject({
      status: 'completed',
      result: { imported: 1, childrenImported: 2, failed: 0 },
    });
    expect((await snapshotFor('SH-2'))!.notes.map((n) => n.body)).toEqual([
      'Delta',
      'Gamma',
    ]);

    // Delimiter splits single-field `notes.body` into 3 notes while leaving
    // 2-column `stages` (`stages.code` + `stages.assigneeId`) untouched.
    const delimRes = await importCsv(
      [
        'code,title,notes.body,stages.code,stages.assigneeId',
        'DL-1,Delimited,"One, Two, , Three",OPEN,',
      ].join('\r\n'),
      { childDelimiter: ',' },
    );
    expect(delimRes).toMatchObject({
      status: 'completed',
      result: { imported: 1, childrenImported: 4, failed: 0 },
    });
    const dl = (await snapshotFor('DL-1'))!;
    expect(dl.notes.map((n) => n.body)).toEqual(['One', 'Three', 'Two']);
    expect(dl.stages.map((s) => s.code)).toEqual(['OPEN']);
  });
});
