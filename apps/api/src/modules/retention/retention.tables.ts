import {
  boolean,
  index,
  integer,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { at, timestamps, uuidPk } from '../../core/database/columns.js';
import {
  tenantReference,
  tenantTable,
} from '../../core/tenancy/tenant-tables.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';

/**
 * A tenant's choice for a declared retention rule (`RetentionModule.forFeature()`):
 * after how many days its records are purged or anonymised, and whether the
 * rule runs at all. A declared rule does nothing in a tenant until the
 * tenant has a row here with `enabled`.
 */
export const retentionPolicies = tenantTable(
  'retention_policies',
  {
    id: uuidPk(),
    /** The declared rule's name: `note`. */
    rule: text('rule').notNull(),
    /** Records older than this are purged or anonymised. */
    days: integer('days').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** The last time a run of this rule finished. */
    lastRunAt: at('last_run_at'),
    /** Records the last run purged or anonymised. */
    lastCount: integer('last_count'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('retention_policies_rule_idx').on(t.tenantId, t.rule),
    index('retention_policies_enabled_idx').on(t.tenantId, t.enabled),
  ],
);

/**
 * Per-organizational-unit overrides for a retention rule declaring `unitColumn`.
 * A unit with a row here follows this rule (including `enabled: false` to
 * exempt it) instead of the tenant-wide policy in `retention_policies`.
 */
export const retentionUnitPolicies = tenantTable(
  'retention_unit_policies',
  {
    id: uuidPk(),
    rule: text('rule').notNull(),
    unitId: uuid('unit_id').notNull(),
    days: integer('days').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    lastRunAt: at('last_run_at'),
    lastCount: integer('last_count'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('retention_unit_policies_rule_unit_idx').on(
      t.tenantId,
      t.rule,
      t.unitId,
    ),
    index('retention_unit_policies_enabled_idx').on(t.tenantId, t.enabled),
    index('retention_unit_policies_unit_id_idx').on(t.tenantId, t.unitId),
    tenantReference(
      'retention_unit_policies_unit_fk',
      [t.tenantId, t.unitId],
      [organizationalUnits.tenantId, organizationalUnits.id],
      'cascade',
    ),
  ],
);
