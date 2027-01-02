import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { listQuery } from '../../core/http/list-query.js';
import type { Principal } from '../../iam/auth/principal.js';
import type { RecordHooks } from './record-extension.js';
import { type RecordFeature, RecordRegistration } from './records.service.js';

const items = pgTable('items', { id: uuid('id'), note: text('note') });

describe('RecordRegistration.listFor', () => {
  const list = listQuery({
    id: { column: items.id, type: 'uuid', ops: ['eq'] },
  });
  const reader = {} as Principal;
  const extra = () => ({
    fields: {
      note: { column: items.note, type: 'string', ops: ['eq'] },
    } as const,
  });
  const registered = (listFields: RecordHooks['listFields']) => {
    const record = new RecordRegistration(
      { list } as unknown as RecordFeature,
      {} as never,
      {} as never,
    );
    record.extensions.push({ listFields } as RecordHooks);
    return record;
  };

  it('makes the list once for as long as an extension gives the same object', async () => {
    let given = extra();
    const record = registered(() => Promise.resolve(given));
    const first = await record.listFor(reader);
    expect(Object.keys(first.fields)).toEqual(['id', 'note']);
    expect(await record.listFor(reader)).toBe(first);
    given = extra();
    expect(await record.listFor(reader)).not.toBe(first);
  });

  it("is the record's own list when there is nothing to add", async () => {
    const record = registered(() => Promise.resolve({ fields: {} }));
    expect(await record.listFor(reader)).toBe(list);
  });
});
