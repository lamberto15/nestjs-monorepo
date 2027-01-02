import { pgTable, uuid } from 'drizzle-orm/pg-core';
import type { RecordTable } from '../records/record.js';
import type { CustomFieldDefinition } from './custom-field.types.js';
import { CustomValuesService } from './custom-values.service.js';

const table = pgTable('invoices', {
  id: uuid('id'),
}) as unknown as RecordTable;

describe('CustomValuesService.listFields', () => {
  const region = {
    key: 'region',
    label: 'Region',
    type: 'select',
    options: [{ value: 'eu', label: 'EU' }],
    filterable: true,
    sortable: false,
    active: true,
  } as CustomFieldDefinition;
  let defined: CustomFieldDefinition[];
  const service = new CustomValuesService(
    {} as never,
    { definitions: () => Promise.resolve(defined) } as never,
    {} as never,
  );
  const listed = (fields: CustomFieldDefinition[], subject = 'Invoice') => {
    defined = fields;
    return service.listFields(subject, table);
  };

  it('gives the same object for the same fields, and another once they filter otherwise', async () => {
    const first = await listed([region]);
    expect(Object.keys(first.fields)).toEqual(['custom.region']);
    // Another tenant's, or only its label changed.
    expect(await listed([{ ...region, id: 'other', label: 'Area' }])).toBe(
      first,
    );
    for (const change of [
      { options: [{ value: 'us', label: 'US' }] },
      { sortable: true },
      { filterable: false },
      { key: 'area' },
    ]) {
      expect(await listed([{ ...region, ...change }])).not.toBe(first);
    }
    expect(await listed([region], 'Order')).not.toBe(first);
  });
});
