import { pgTable, text } from 'drizzle-orm/pg-core';
import { readableColumns, withholdColumns } from './withheld-columns.js';

const table = (name: string) =>
  pgTable(name, { id: text('id'), privateKey: text('private_key') });

describe('readableColumns()', () => {
  it('leaves out, by property, the columns withheld from reading', () => {
    const keys = table('spec_keys');
    withholdColumns(keys, [keys.privateKey]);
    expect(readableColumns(keys)).toEqual({ id: keys.id });
  });

  it('keeps every column of a table that withholds none, or only their update', () => {
    const plain = table('spec_plain');
    const log = table('spec_log');
    withholdColumns(log, [log.privateKey], { privileges: ['update'] });
    for (const each of [plain, log]) {
      expect(readableColumns(each)).toEqual({
        id: each.id,
        privateKey: each.privateKey,
      });
    }
  });
});
