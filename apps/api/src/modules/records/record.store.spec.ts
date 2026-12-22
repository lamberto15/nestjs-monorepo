import { field } from '../fields/field.js';
import { RecordStore } from './record.store.js';
import type { RecordHooks } from './record-extension.js';
import type { RecordFeature, Records } from './records.service.js';

/** The store's hooks with nothing else: the write stops at the refusal, before any query. */
const storeWith = (...extensions: Partial<RecordHooks>[]) =>
  stubbedStore({ extensions });

function stubbedStore({
  extensions = [],
  declaration = { unit: false, fields: {} },
  access = {},
  tx = {},
}: {
  extensions?: Partial<RecordHooks>[];
  declaration?: object;
  access?: object;
  tx?: object;
}) {
  const feature = {
    declaration: { subject: 'Invoice', ...declaration },
  } as unknown as RecordFeature;
  const records = {
    of: () => ({ extensions }),
  } as unknown as Records;
  const txHost = {
    withTransaction: (work: () => unknown) => work(),
    isTransactionActive: () => true,
    tx,
  };
  const unused = {} as never;
  return new RecordStore(
    feature,
    txHost as never,
    records,
    access as never,
    unused,
    unused,
    unused,
    unused,
  );
}

class Numbering {
  creating = () => Promise.resolve({ number: 'INV-1' });
  updating = () => Promise.resolve({ number: 'INV-2' });
}
class Renumbering {
  creating = () => Promise.resolve({ number: 'X-1' });
  updating = () => Promise.resolve({ number: 'X-2' });
}

const owner = { kind: 'system', key: 'test', label: 'Test' } as never;

describe('RecordStore hooks', () => {
  it('refuses two creating hooks returning one column, naming both', async () => {
    const store = storeWith(new Numbering(), new Renumbering());
    await expect(store.create(owner, { title: 'A' })).rejects.toThrow(
      'Invoice: Numbering and Renumbering both set "number" in one write',
    );
  });

  it('refuses two updating hooks returning one column', async () => {
    const store = storeWith(new Numbering(), new Renumbering());
    vi.spyOn(store, 'findOne').mockResolvedValue({ id: '1', ownerId: 'x' });
    await expect(store.update(owner, '1', {})).rejects.toThrow(
      /Numbering and Renumbering both set "number"/,
    );
  });
});

describe('RecordStore.create', () => {
  it("refuses a record its creator's own condition on `create` leaves out (403), whose body takes no unit", async () => {
    const created = vi.fn();
    const store = stubbedStore({
      extensions: [{ created }],
      // Some invoices, not this one.
      access: { can: (...asked: unknown[]) => Promise.resolve(!asked[3]) },
      tx: {
        insert: () => ({
          values: () => ({ returning: () => Promise.resolve([{ id: '1' }]) }),
        }),
      },
    });
    await expect(store.create(owner, { title: 'A' })).rejects.toMatchObject({
      status: 403,
      response: { code: 'forbidden' },
    });
    expect(created).not.toHaveBeenCalled();
  });

  it('asks a condition on `create` with the defaults, where the body names a unit too', async () => {
    const can = vi.fn().mockResolvedValue(true);
    const store = stubbedStore({
      declaration: {
        unit: 'fromRequest',
        fields: {
          status: field.enum(['draft', 'sent']).default('draft'),
          note: field.text().optional(),
          title: field.string(),
        },
      },
      access: { can },
      tx: {
        select: () => ({
          from: () => ({ where: () => Promise.resolve([{ id: 'north' }]) }),
        }),
        insert: () => {
          throw new Error('Asked before it is written.');
        },
      },
    });
    const input = { title: 'A', unitId: 'north' };
    await expect(store.create(owner, input, { input })).rejects.toThrow(
      'Asked before',
    );
    await store.assertMayCreate(owner, input);
    const asked = can.mock.calls.map((call) => call[3] as object);
    expect(asked[0]).toMatchObject({ ...input, status: 'draft', note: null });
    expect(asked[1]).toEqual(asked[0]);
  });
});

describe('RecordStore write inputs', () => {
  it('are typed from the row: a mistyped column or value does not compile', () => {
    type Row = { id: string; ownerId: string; title: string };
    const store = storeWith() as unknown as RecordStore<Row>;
    const owner = { kind: 'system', key: 'test', label: 'Test' } as never;
    // Type-level only: never awaited.
    const compileOnly = () => {
      void store.create(owner, { title: 'A' });
      // @ts-expect-error `titel` is no column of the row.
      void store.create(owner, { titel: 'A' });
      // @ts-expect-error a title is a string.
      void store.update(owner, '1', { title: 3 });
    };
    expect(compileOnly).toBeTypeOf('function');
  });
});
