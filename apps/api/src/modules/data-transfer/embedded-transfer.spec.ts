import { BadRequestException } from '@nestjs/common';
import {
  isContiguousKeyContinuation,
  parentFieldConflicts,
  parentHasData,
  splitRowByPrefixes,
} from './child-grouping.js';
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
