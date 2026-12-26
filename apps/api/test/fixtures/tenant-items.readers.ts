import { databaseReader } from '../../src/core/database/readers.js';
import { tenantItemNames } from './tenant-items.tables.js';

/** A reader as a module declares one: found by glob (readers.e2e-spec.ts). */
export const TENANT_ITEMS_READER = databaseReader({
  role: 'test_tenant_items_reader',
  views: [tenantItemNames],
  // A module's would be a secret() variable of its *.config.ts.
  password: () => undefined,
});
