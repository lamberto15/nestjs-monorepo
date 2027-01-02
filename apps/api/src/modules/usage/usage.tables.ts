import {
  bigint,
  date,
  index,
  integer,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamps, uuidPk } from '../../core/database/columns.js';
import {
  tenantReference,
  tenantTable,
} from '../../core/tenancy/tenant-tables.js';
import { apiClients } from '../../iam/auth/auth.tables.js';

/**
 * API clients' requests per UTC day and route, rolled up every night from
 * the live Redis counters (UsageRollupJob). `route` is `<METHOD> <pattern>`
 * (`GET /v1/notes/{id}`); a day's total is their sum.
 */
export const apiUsage = tenantTable(
  'api_usage',
  {
    id: uuidPk(),
    clientId: uuid('client_id').notNull(),
    day: date('day').notNull(),
    route: text('route').notNull(),
    count: integer('count').notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('api_usage_client_day_route_idx').on(
      t.tenantId,
      t.clientId,
      t.day,
      t.route,
    ),
    index('api_usage_day_idx').on(t.day),
    tenantReference(
      'api_usage_client_fk',
      [t.tenantId, t.clientId],
      [apiClients.tenantId, apiClients.id],
    ),
  ],
);

/**
 * A tenant's counts of the meters modules declare (`defineMeter()`), per
 * UTC day: one row per meter and day, added to in place
 * (UsageMeters.increment), kept USAGE_RETENTION_DAYS.
 */
export const usageMeters = tenantTable(
  'usage_meters',
  {
    id: uuidPk(),
    meter: text('meter').notNull(),
    day: date('day').notNull(),
    count: bigint('count', { mode: 'number' }).notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('usage_meters_meter_day_idx').on(t.tenantId, t.meter, t.day),
    index('usage_meters_day_idx').on(t.day),
    // The list's two orders: without them a page walks every tenant's rows.
    index('usage_meters_tenant_id_id_idx').on(t.tenantId, t.id),
    index('usage_meters_tenant_day_id_idx').on(t.tenantId, t.day, t.id),
  ],
);

/** An API client's daily request quota; no row: unlimited. */
export const apiClientQuotas = tenantTable(
  'api_client_quotas',
  {
    id: uuidPk(),
    clientId: uuid('client_id').notNull(),
    dailyQuota: integer('daily_quota').notNull(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('api_client_quotas_client_idx').on(t.tenantId, t.clientId),
    tenantReference(
      'api_client_quotas_client_fk',
      [t.tenantId, t.clientId],
      [apiClients.tenantId, apiClients.id],
    ),
  ],
);
