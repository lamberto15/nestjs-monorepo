import { BadRequestException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { Workbook, writeXlsx } from 'turbosheet';
import {
  expandChildEntries,
  isContiguousKeyContinuation,
  parentFieldConflicts,
  parentHasData,
  splitRowByPrefixes,
} from './child-grouping.js';
import { readRecords } from './formats.js';
import {
  mappingProblems,
  MappingError,
  renameHeaders,
} from './import-mapping.js';
import { TransferExtension } from './data-transfer.extension.js';
import {
  ChildWriteError,
  RecordTransfers,
  refusal,
} from './record-transfers.js';
import { defineRecord } from '../records/record.js';
import { field, type Referenced } from '../fields/field.js';
import { recordTableOf } from '../records/record-relations.js';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { testItems } from '../../../test/fixtures/test-items/test-items.tables.js';
import { TEST_STAGE } from '../../../test/fixtures/stages/test-stage.record.js';
import { testStages } from '../../../test/fixtures/stages/test-stages.tables.js';
import { TEST_NOTE } from '../../../test/fixtures/notes/test-note.record.js';
import { testNotes } from '../../../test/fixtures/notes/test-notes.tables.js';

describe('child-grouping', () => {
  const prefixes = new Set(['stages', 'notes']);

  it('splits parent and prefixed child cells cleanly', () => {
    const { parentRecord, childrenByPrefix } = splitRowByPrefixes(
      {
        title: 'Alpha',
        code: 'A-1',
        'stages.id': '11111111-1111-4111-8111-111111111111',
        'stages.code': 'OPEN',
        'notes.body': '',
      },
      prefixes,
    );
    expect(parentRecord).toEqual({ title: 'Alpha', code: 'A-1' });
    expect(childrenByPrefix.get('stages')).toEqual({
      raw: { id: '11111111-1111-4111-8111-111111111111', code: 'OPEN' },
      childId: '11111111-1111-4111-8111-111111111111',
      hasData: true,
    });
    expect(childrenByPrefix.get('notes')).toEqual({
      raw: { body: '' },
      hasData: false,
    });
  });

  it('detects whether a parent row has writable data or only continuation blanks', () => {
    expect(
      parentHasData({ title: '', code: '  ', owner: 'Alice' }, TEST_ITEM),
    ).toBe(false);
    expect(parentHasData({ title: 'Alpha', code: '' }, TEST_ITEM)).toBe(true);
    expect(parentHasData({ id: 'uuid-1', title: '' }, TEST_ITEM, 'id')).toBe(
      true,
    );
    expect(parentHasData({ 'custom.region': 'EU', title: '' }, TEST_ITEM)).toBe(
      true,
    );
  });

  it('matches contiguous key continuations and reports conflicting parent fields', () => {
    const first = { code: 'A-1', title: 'Alpha', body: 'Hello' };
    expect(
      isContiguousKeyContinuation(
        first,
        { code: 'A-1', title: 'Alpha' },
        TEST_ITEM,
        'code',
      ),
    ).toBe(true);
    expect(
      isContiguousKeyContinuation(
        first,
        { code: 'A-1', title: 'Alpha' },
        TEST_ITEM,
      ),
    ).toBe(true);
    expect(
      isContiguousKeyContinuation(
        first,
        { code: 'A-2', title: 'Beta' },
        TEST_ITEM,
        'code',
      ),
    ).toBe(false);

    expect(
      parentFieldConflicts(first, { code: 'A-1', title: 'Alpha' }, TEST_ITEM),
    ).toEqual([]);
    expect(
      parentFieldConflicts(
        first,
        { code: 'A-1', title: 'Different' },
        TEST_ITEM,
      ),
    ).toEqual([
      { field: 'title', message: 'Conflicts with the group parent value.' },
    ]);
    // The unit a new record goes to; one found by its key keeps its own.
    const [north, south] = [{ unitId: 'north' }, { unitId: 'south' }];
    expect(
      parentFieldConflicts(north, south, TEST_ITEM).map((c) => c.field),
    ).toEqual(['unitId']);
    expect(parentFieldConflicts(north, north, TEST_ITEM)).toEqual([]);
    expect(parentFieldConflicts(north, south, TEST_ITEM, 'code')).toEqual([]);
    expect(parentFieldConflicts(north, south, TEST_STAGE)).toEqual([]);
  });
});

describe('ChildWriteError refusal unwrapping', () => {
  it('preserves the child row number and prefixes every field path', () => {
    const err = new ChildWriteError(
      4,
      'stages',
      new BadRequestException({
        code: 'validation_failed',
        errors: [
          { path: 'assigneeId', message: 'No member' },
          { path: '', message: 'Bad row' },
        ],
      }),
    );
    expect(refusal(err, 1)).toEqual([
      { row: 4, path: 'stages.assigneeId', message: 'No member' },
      { row: 4, path: 'stages', message: 'Bad row' },
    ]);
  });
});

describe('RecordTransfers.onModuleInit embedIn validation', () => {
  const tableOf = new Map<unknown, unknown>([
    [TEST_ITEM, testItems],
    [TEST_STAGE, testStages],
    [TEST_NOTE, testNotes],
  ]);

  function bootWith(
    entries: {
      declaration: typeof TEST_ITEM | typeof TEST_STAGE | typeof TEST_NOTE;
      embedIn?: { field: string; prefix: string };
    }[],
  ) {
    const registrations = entries.map(({ declaration, embedIn }) => ({
      declaration,
      feature: { table: tableOf.get(declaration) },
      extensions: [
        new TransferExtension(declaration, embedIn ? { embedIn } : {}),
      ],
    }));
    const transfers = new RecordTransfers(
      { all: () => registrations } as never,
      {} as never,
      {} as never,
      {} as never,
      { getProviders: () => [] } as never,
      {} as never,
    );
    transfers.onModuleInit();
    return transfers;
  }

  it('registers valid parent/child embeds and exposes withinKey', () => {
    const transfers = bootWith([
      { declaration: TEST_ITEM },
      {
        declaration: TEST_STAGE,
        embedIn: { field: 'itemId', prefix: 'stages' },
      },
      {
        declaration: TEST_NOTE,
        embedIn: { field: 'itemId', prefix: 'notes' },
      },
    ]);
    const embeds = transfers.embeddedChildren({
      declaration: TEST_ITEM,
    } as never);
    expect(embeds.map((e) => [e.prefix, e.field, e.withinKey])).toEqual([
      ['stages', 'itemId', 'code'],
      ['notes', 'itemId', undefined],
    ]);
  });

  it('rejects missing parent DataTransfer opt-in', () => {
    expect(() =>
      bootWith([
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'itemId', prefix: 'stages' },
        },
      ]),
    ).toThrow(/did not opt into DataTransferModule/);
  });

  it('rejects duplicate prefixes or collisions with parent fields and reserved names', () => {
    expect(() =>
      bootWith([
        { declaration: TEST_ITEM },
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'itemId', prefix: 'items' },
        },
        {
          declaration: TEST_NOTE,
          embedIn: { field: 'itemId', prefix: 'items' },
        },
      ]),
    ).toThrow(/duplicate DataTransfer embedIn prefix "items"/);

    expect(() =>
      bootWith([
        { declaration: TEST_ITEM },
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'itemId', prefix: 'title' },
        },
      ]),
    ).toThrow(/collides with a field on TestItem/);

    expect(() =>
      bootWith([
        { declaration: TEST_ITEM },
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'itemId', prefix: 'custom' },
        },
      ]),
    ).toThrow(/invalid or reserved/);
  });

  it('rejects two-level nested embedding and non-reference fields', () => {
    const subChild = defineRecord({
      subject: 'SubChild',
      path: 'sub-children',
      noun: 'sub child',
      table: 'test_notes',
      softDelete: false,
      unit: false,
      fields: {
        stageId: field.ref((): Referenced => recordTableOf(TEST_STAGE)),
      },
    });
    tableOf.set(subChild, testNotes);

    expect(() =>
      bootWith([
        { declaration: TEST_ITEM },
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'itemId', prefix: 'stages' },
        },
        {
          declaration: subChild as never,
          embedIn: { field: 'stageId', prefix: 'subs' },
        },
      ]),
    ).toThrow(/single-level children only/);

    expect(() =>
      bootWith([
        { declaration: TEST_ITEM },
        {
          declaration: TEST_STAGE,
          embedIn: { field: 'code', prefix: 'stages' },
        },
      ]),
    ).toThrow(/is not a record reference/);
  });
});

describe('single-field child shorthand', () => {
  it('expands multi-column arrays and delimited strings for single-field child tables only', () => {
    expect(expandChildEntries({ body: ['Alpha', 'Beta', '  '] })).toEqual([
      { body: 'Alpha' },
      { body: 'Beta' },
    ]);
    expect(expandChildEntries({ body: 'First, Second, , Third' }, ',')).toEqual(
      [{ body: 'First' }, { body: 'Second' }, { body: 'Third' }],
    );
    expect(expandChildEntries({ code: 'A, B', assigneeId: '' }, ',')).toEqual([
      { code: 'A, B', assigneeId: '' },
    ]);
    expect(expandChildEntries({ id: 'uuid-1, uuid-2' }, ',')).toEqual([
      { id: 'uuid-1, uuid-2' },
    ]);
  });

  it('allows duplicate mapped headers only for single-field non-id child targets', () => {
    const repeatable = new Set(['notes', 'stages']);
    expect(
      renameHeaders(
        ['title', 'entry_1', 'entry_2'],
        { entry_1: 'notes.body', entry_2: 'notes.body' },
        repeatable,
      ),
    ).toEqual(['title', 'notes.body', 'notes.body']);

    expect(() =>
      renameHeaders(
        ['title', 'c1', 'c2', 'c3'],
        { c1: 'stages.code', c2: 'stages.code', c3: 'stages.assigneeId' },
        repeatable,
      ),
    ).toThrow(MappingError);

    expect(
      mappingProblems(
        { entry_1: 'notes.body', entry_2: 'notes.body' },
        [
          { name: 'title', type: 'text', required: true },
          { name: 'notes.body', type: 'text', required: true },
        ],
        repeatable,
      ),
    ).toEqual([]);

    expect(
      mappingProblems(
        { a: 'title', b: 'title', c1: 'notes.body', c2: 'notes.body' },
        [
          { name: 'title', type: 'text', required: true },
          { name: 'notes.body', type: 'text', required: true },
        ],
        repeatable,
      ),
    ).toEqual(['"a" and "b" both map to "title".']);
  });

  it('collects repeated single-field child headers into arrays in CSV and XLSX', async () => {
    const csv = 'title,n1,n2\r\nRow 1,Alpha,Beta\r\n';
    const csvOut = [];
    for await (const { record } of readRecords('csv', Readable.from(csv), {
      mapping: { n1: 'notes.body', n2: 'notes.body' },
      repeatablePrefixes: new Set(['notes']),
    })) {
      csvOut.push(record);
    }
    expect(csvOut).toEqual([
      { title: 'Row 1', 'notes.body': ['Alpha', 'Beta'] },
    ]);

    const wb = new Workbook();
    const ws = wb.addWorksheet('Data');
    ws.addRow(['title', 'n1', 'n2']);
    ws.addRow(['Row 1', 'Alpha', 'Beta']);
    const xlsxBytes = writeXlsx(wb);
    const xlsxOut = [];
    for await (const { record } of readRecords(
      'xlsx',
      Readable.from(Buffer.from(xlsxBytes)),
      {
        mapping: { n1: 'notes.body', n2: 'notes.body' },
        repeatablePrefixes: new Set(['notes']),
      },
    )) {
      xlsxOut.push(record);
    }
    expect(xlsxOut).toEqual([
      { title: 'Row 1', 'notes.body': ['Alpha', 'Beta'] },
    ]);
  });
});
