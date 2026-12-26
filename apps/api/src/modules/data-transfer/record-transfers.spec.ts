import { field } from '../fields/field.js';
import { defineRecord, recordTable } from '../records/record.js';
import { recordTableOf } from '../records/record-relations.js';
import { RecordTransfers, refusal } from './record-transfers.js';

/** A failed query as Drizzle throws it: the driver's error in its cause. */
const failed = (code: string) =>
  new Error('Failed query', {
    cause: Object.assign(new Error('pg'), { code }),
  });

describe('refusal', () => {
  it("refuses a row for a value the database refuses, as the record's route would", () => {
    expect(refusal(failed('22003'), 3)).toEqual([
      {
        row: 3,
        path: '',
        message: 'A value in the request is not valid for its field.',
      },
    ]);
    // A unique index of the project's own, which no hook maps.
    expect(refusal(failed('23505'), 3)).toEqual([
      {
        row: 3,
        path: '',
        message: 'It conflicts with one that already exists.',
      },
    ]);
  });

  it('leaves what is not the fault of the row to the import: the database gone, or busy', () => {
    expect(refusal(failed('57P01'), 3)).toBeUndefined();
    expect(refusal(failed('57014'), 3)).toBeUndefined();
  });
});

describe('a reference cell naming a record by its number', () => {
  const options = { softDelete: false, unit: false } as const;
  const ORDER = defineRecord({
    ...options,
    subject: 'TransferOrder',
    path: 'transfer-orders',
    noun: 'order',
    table: 'transfer_orders',
    fields: { number: field.int().unique() },
  });
  recordTable(ORDER);
  const LINE = defineRecord({
    ...options,
    subject: 'TransferLine',
    path: 'transfer-lines',
    noun: 'line',
    table: 'transfer_lines',
    fields: { orderId: field.ref(() => recordTableOf(ORDER)) },
  });

  it('finds none past the range of its column, without asking the database', async () => {
    const asked: unknown[] = [];
    const transfers = new RecordTransfers(
      {} as never,
      { sqlFilter: () => undefined } as never,
      {} as never,
      {} as never,
      {} as never,
      {
        idOfKey: (_key: unknown, value: unknown) => {
          asked.push(value);
          return 'an-id';
        },
      } as never,
    );
    const read = transfers.referenceReader(
      {} as never,
      { declaration: LINE } as never,
    );
    expect(await read({ orderId: '2147483647' })).toEqual([]);
    expect(await read({ orderId: '2147483648' })).toEqual([
      { path: 'orderId', message: 'No order whose number is "2147483648".' },
    ]);
    expect(asked).toEqual([2_147_483_647]);
  });
});
