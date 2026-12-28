import { text, uniqueIndex } from 'drizzle-orm/pg-core';
import { uuidPk } from '../../src/core/database/columns.js';
import { withholdColumns } from '../../src/core/database/withheld-columns.js';
import {
  encrypted,
  encryptedText,
} from '../../src/core/encryption/encrypted-columns.js';
import { tenantTable } from '../../src/core/tenancy/tenant-tables.js';

/**
 * A tenant table whose credential the app's role may write and not read, for
 * the tests of what reads a tenant's tables whole (tenant-move,
 * data-transfer). global-setup.ts imports it, so the template withholds it.
 */
export const tenantKeys = tenantTable(
  'test_tenant_keys',
  {
    id: uuidPk(),
    name: text('name').notNull(),
    privateKey: encryptedText('private_key').notNull(),
  },
  (t) => [uniqueIndex('test_tenant_keys_name_idx').on(t.tenantId, t.name)],
);
encrypted(tenantKeys.privateKey);
withholdColumns(tenantKeys, [tenantKeys.privateKey]);
