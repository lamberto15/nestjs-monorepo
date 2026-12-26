import { randomBytes } from 'node:crypto';
import type { DiscoveryService } from '@nestjs/core';
import {
  type PgColumn,
  PgDialect,
  pgTable,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { logRedaction } from '../logging/redaction.js';
import { normalizers } from './data-cipher.js';
import {
  blindIndexText,
  EncryptedColumns,
  encrypted,
  encryptedColumn,
  encryptedText,
} from './encrypted-columns.js';
import { EncryptionService } from './encryption.service.js';

const customers = pgTable('spec_customers', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  taxNumber: encryptedText('tax_number'),
  taxNumberIndex: blindIndexText('tax_number_index'),
  note: text('note'),
});
const settings = pgTable('spec_settings', {
  id: uuid('id').primaryKey(),
  apiSecret: encryptedText('api_secret'),
});
encrypted(customers.taxNumber, {
  blindIndex: customers.taxNumberIndex,
  normalize: normalizers.exact,
});
encrypted(settings.apiSecret);
/** What an app without keys may have, in the clear or not at all. */
const optional = pgTable('spec_optional', {
  id: uuid('id').primaryKey(),
  value: encryptedText('value').notNull(),
  secret: encryptedText('secret'),
});
encrypted(optional.value, { withoutKeys: 'clear' });
encrypted(optional.secret, { withoutKeys: 'empty' });

const TENANT = '0190f5d6-6d5a-7000-8000-000000000001';
const OTHER = '0190f5d6-6d5a-7000-8000-000000000002';
const key = () => randomBytes(32).toString('base64');

/** A service whose discovery finds one provider listing `columns`. */
const service = (
  keys: { dataKeys?: string[]; indexKeys?: string[] },
  columns: PgColumn[] = [customers.taxNumber, settings.apiSecret],
) =>
  new EncryptionService({ dataKeys: [], indexKeys: [], ...keys }, {
    getProviders: () => [{}],
    getMetadataByDecorator: () => columns,
  } as unknown as DiscoveryService);

describe('encrypted(): the declaration', () => {
  it('reads the binding and tenant from the table', () => {
    expect(encryptedColumn(customers.taxNumber)).toMatchObject({
      key: 'taxNumber',
      bindingTable: 'spec_customers',
      bindingColumn: 'tax_number',
      blindIndex: { key: 'taxNumberIndex' },
    });
    expect(encryptedColumn(customers.taxNumber).tenantColumn).toBe(
      customers.tenantId,
    );
    expect(encryptedColumn(settings.apiSecret).tenantColumn).toBeUndefined();
  });

  it('refuses a second declaration, a non-text column, an index without a normalizer', () => {
    expect(() => encrypted(customers.taxNumber)).toThrow(/twice/);
    expect(() => encrypted(customers.tenantId)).toThrow(/is text/);
    expect(() =>
      encrypted(customers.note, { blindIndex: customers.taxNumberIndex }),
    ).toThrow(/normalizer/);
    expect(() => encryptedColumn(customers.note)).toThrow(/not declared/);
  });

  it('is discoverable by its decorator key', () => {
    expect(typeof EncryptedColumns.KEY).toBe('string');
  });
});

describe('EncryptionService', () => {
  it('finds the columns of the providers that list them, once each', () => {
    const { taxNumber } = customers;
    expect(
      service({}, [taxNumber, settings.apiSecret, taxNumber])
        .columns()
        .map((c) => c.name),
    ).toEqual(['spec_customers.tax_number', 'spec_settings.api_secret']);
  });

  it('refuses to boot without keys once a column is encrypted or indexed', () => {
    expect(() => service({}).onModuleInit()).toThrow(
      /DATA_ENCRYPTION_KEYS is not set.*spec_customers\.tax_number/,
    );
    expect(() => service({ dataKeys: [key()] }).onModuleInit()).toThrow(
      /BLIND_INDEX_KEYS is not set/,
    );
    expect(() =>
      service({ dataKeys: [key()], indexKeys: [key()] }).onModuleInit(),
    ).not.toThrow();
    expect(() => service({}, []).onModuleInit()).not.toThrow();
  });

  it('asks no keys for a column that may do without them, nor hides its property everywhere', () => {
    const encryption = service({}, [optional.value, optional.secret]);
    expect(() => encryption.onModuleInit()).not.toThrow();
    expect(encryption.columns()).toHaveLength(2);
    expect(encryption.withoutEncrypted({ value: 1, secret: 2 })).toEqual({
      value: 1,
      secret: 2,
    });
  });

  it("keeps an encrypted column's property out of the logs, by its name", () => {
    expect(
      logRedaction.redactText(
        'Checked { taxNumber: DE129, apiSecret: s3, note: hello, value: 7 }',
      ),
    ).toBe(
      'Checked { taxNumber: [REDACTED], apiSecret: [REDACTED], note: hello, value: 7 }',
    );
  });

  it('refuses the same key for data and indexes', () => {
    const shared = key();
    expect(() => service({ dataKeys: [shared], indexKeys: [shared] })).toThrow(
      /share a key/,
    );
  });

  it('seals a value with its index, binds it to the tenant, and finds it by value', () => {
    const encryption = service({ dataKeys: [key()], indexKeys: [key()] });
    const sealed = encryption.seal(customers.taxNumber, ' DE123 ', TENANT);
    expect(Object.keys(sealed)).toEqual(['taxNumber', 'taxNumberIndex']);
    expect(
      encryption.decrypt(customers.taxNumber, sealed.taxNumber, TENANT),
    ).toBe(' DE123 ');
    expect(() =>
      encryption.decrypt(customers.taxNumber, sealed.taxNumber, OTHER),
    ).toThrow(/authentication failed/);
    // Normalized (exact: trimmed) before indexing.
    expect(sealed.taxNumberIndex).toBe(
      encryption.blindIndex(customers.taxNumber, 'DE123', TENANT),
    );
    const condition = new PgDialect().sqlToQuery(
      encryption.lookup(customers.taxNumber, 'DE123', TENANT),
    );
    expect(condition.sql).toContain('"tax_number_index" in');
    expect(condition.params).toEqual([sealed.taxNumberIndex]);
    expect(encryption.seal(customers.taxNumber, null, TENANT)).toEqual({
      taxNumber: null,
      taxNumberIndex: null,
    });
  });

  it('takes the tenant from the seam when none is given', () => {
    const encryption = new EncryptionService(
      { dataKeys: [key()], indexKeys: [key()] },
      {} as DiscoveryService,
      { current: () => TENANT },
    );
    const stored = encryption.encrypt(customers.taxNumber, 'x');
    expect(encryption.decrypt(customers.taxNumber, stored, TENANT)).toBe('x');
  });

  it('needs the tenant for a tenant table, none for a global one', () => {
    const encryption = service({ dataKeys: [key()], indexKeys: [key()] });
    expect(() => encryption.encrypt(customers.taxNumber, 'x')).toThrow(
      /needs a tenant/,
    );
    const stored = encryption.encrypt(settings.apiSecret, 'x');
    expect(encryption.decrypt(settings.apiSecret, stored)).toBe('x');
    expect(() => encryption.lookup(settings.apiSecret, 'x')).toThrow(
      /no blind index/,
    );
  });

  it('knows a stale row and rewrites it under the current keys', () => {
    const [oldData, oldIndex] = [key(), key()];
    const before = service({ dataKeys: [oldData], indexKeys: [oldIndex] });
    const sealed = before.seal(customers.taxNumber, 'DE123', TENANT);
    const entry = encryptedColumn(customers.taxNumber);
    expect(before.isStale(entry, sealed.taxNumber, sealed.taxNumberIndex)).toBe(
      false,
    );

    const afterData = service({
      dataKeys: [key(), oldData],
      indexKeys: [oldIndex],
    });
    expect(
      afterData.isStale(entry, sealed.taxNumber, sealed.taxNumberIndex),
    ).toBe(true);
    const afterIndex = service({
      dataKeys: [oldData],
      indexKeys: [key(), oldIndex],
    });
    expect(
      afterIndex.isStale(entry, sealed.taxNumber, sealed.taxNumberIndex),
    ).toBe(true);

    const rewritten = afterData.rewrite(entry, sealed.taxNumber!, TENANT);
    expect(afterData.keyIdOf(rewritten.value)).toBe(afterData.currentKeyId);
    expect(rewritten.value.startsWith(afterData.currentPrefix()!)).toBe(true);
    expect(rewritten.index?.startsWith(afterData.currentIndexPrefix()!)).toBe(
      true,
    );
    expect(
      afterData.decrypt(customers.taxNumber, rewritten.value, TENANT),
    ).toBe('DE123');
    expect(afterData.isStale(entry, rewritten.value, rewritten.index)).toBe(
      false,
    );
    expect(afterData.isStale(entry, null)).toBe(false);
  });

  it('seals a value in the clear only where the column may hold one, and never a damaged one', () => {
    const encryption = service({ dataKeys: [key()] });
    const value = encryptedColumn(optional.value);
    const sealed = encryption.rewrite(value, 'in the clear', null).value;
    expect(encryption.decrypt(optional.value, sealed)).toBe('in the clear');
    expect(() => encryption.rewrite(value, sealed.slice(0, -30), null)).toThrow(
      /did not open/,
    );
    expect(() =>
      encryption.rewrite(encryptedColumn(optional.secret), 'planted', null),
    ).toThrow(/malformed/);
  });

  it('knows the encrypted properties and strips them at any depth', () => {
    const encryption = service({});
    const names = encryption.properties();
    expect(names.has('taxNumber')).toBe(true);
    expect(names.has('taxNumberIndex')).toBe(true);
    expect(names.has('id')).toBe(false);
    const when = new Date();
    expect(
      encryption.withoutEncrypted({
        name: 'Ada',
        taxNumber: 'v1.k.iv.ct.tag',
        taxNumberIndex: 'k.mac',
        when,
        nested: { apiSecret: 'x', taxNumber: 'x', kept: 1 },
        list: [{ taxNumber: 'y', ok: true }],
      }),
    ).toEqual({
      name: 'Ada',
      when,
      nested: { kept: 1 },
      list: [{ ok: true }],
    });
  });

  // Last: it closes the list for the whole file.
  it("takes a table first loaded once the logger is built (a removed module's, by the migration)", () => {
    logRedaction.freeze('createLogger()');
    const kept = pgTable('spec_kept', {
      id: uuid('id').primaryKey(),
      phone: encryptedText('phone'),
    });
    expect(encrypted(kept.phone).name).toBe('spec_kept.phone');
  });
});
