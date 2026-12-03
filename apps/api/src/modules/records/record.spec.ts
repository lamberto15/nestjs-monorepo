import { field } from '../fields/field.js';
import { defineRecord, recordView } from './record.js';

describe('recordView', () => {
  const ITEM = defineRecord({
    subject: 'Widget',
    path: 'widgets',
    noun: 'widget',
    table: 'widgets',
    softDelete: false,
    unit: false,
    fields: {
      title: field.string(),
      price: field.money(),
    },
  });

  it('excludes extra table columns (e.g. encrypted ciphertexts, blind indexes) unless listed in include', () => {
    const row = {
      id: 'w1',
      tenantId: 't1',
      ownerId: 'user:u1',
      title: 'Bolt',
      priceMinor: 1250n,
      priceCurrency: 'EUR',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      search: 'bolt',
      // Extra table columns added via recordTable(..., { columns })
      secretCiphertext: 'enc:v1:abc',
      secretBlindIndex: 'deadbeef',
      // Add-on column declared in shows
      number: 'WDG-0001',
    };

    const view = recordView(ITEM, row, { include: ['number'] });
    expect(view).toEqual({
      id: 'w1',
      ownerId: 'user:u1',
      title: 'Bolt',
      price: { amount: '12.50', currency: 'EUR' },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      number: 'WDG-0001',
    });
    expect(view).not.toHaveProperty('secretCiphertext');
    expect(view).not.toHaveProperty('secretBlindIndex');
    expect(view).not.toHaveProperty('tenantId');
    expect(view).not.toHaveProperty('search');
  });
});
