import { index, pgView, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { timestamps, uuidPk } from '../../src/core/database/columns.js';
import {
  tenantReference,
  tenantTable,
} from '../../src/core/tenancy/tenant-tables.js';

/**
 * A tenant table for the tests only, declared as a module declares one:
 * names unique per tenant, and a parent within the tenant (a composite key).
 */
export const tenantItems = tenantTable(
  'test_tenant_items',
  {
    id: uuidPk(),
    name: text('name').notNull(),
    parentId: uuid('parent_id'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('test_tenant_items_name_idx').on(t.tenantId, t.name),
    index('test_tenant_items_parent_idx').on(t.parentId),
    tenantReference(
      'test_tenant_items_parent_fk',
      [t.tenantId, t.parentId],
      [t.tenantId, t.id],
    ),
  ],
  { referenced: true },
);

/**
 * A view an outside reader reads (core/database/readers.ts): owned by the
 * tables' owner, so the reader needs no grant on the table, and still
 * bound by the table's wall (row-level security is forced, the owner's
 * reads included).
 */
export const tenantItemNames = pgView('test_tenant_item_names').as((qb) =>
  qb
    .select({
      id: tenantItems.id,
      tenantId: tenantItems.tenantId,
      name: tenantItems.name,
    })
    .from(tenantItems),
);
