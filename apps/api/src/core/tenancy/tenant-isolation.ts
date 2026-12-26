import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgPolicy } from 'drizzle-orm/pg-core';
import type { ClientBase, Pool, PoolConfig } from 'pg';
import type { Database } from '../database/database.js';
import { rowLevelSecurity } from './row-level-security.js';

/**
 * Everything that depends on how tenants are kept apart, behind one seam
 * (the owner's decision: modules never know the isolation mode). It has one
 * implementation, row-level security (row-level-security.ts); an interface
 * with a single implementation is otherwise against the rules, and is here
 * so that schema-per-tenant or database-per-tenant can replace it without
 * a module changing (README.md, "Other isolation modes").
 */
/**
 * Whose rows a table with a `tenant_id` holds, and so its wall:
 * `tenant`: a tenant's alone (tenantTable()); `tenant-or-none`: a
 * tenant's, or no tenant's, these seen only outside every tenant
 * (tenantTable()'s `nullRows: 'outside'`); `global`: a global table
 * whose rows name a tenant, read before a request has one (globalTable()).
 */
export type TenantRows = 'tenant' | 'tenant-or-none' | 'global';

export interface TenantIsolation {
  /**
   * What a table with a `tenant_id` declares besides its columns, so `pnpm
   * db:generate` emits it (tenantTable(), globalTable()).
   */
  tableWall(table: string, tenantId: AnyPgColumn, rows: TenantRows): PgPolicy[];

  /**
   * The pool every query of the app goes through: each query and each
   * transaction bound to the tenant scope of its async context, and the
   * cross-tenant scope sent to the maintenance role's connections
   * (`acrossTenants`; refused without them). Checks the runtime role first.
   */
  connect(settings: {
    app: PoolConfig;
    acrossTenants?: PoolConfig;
    /**
     * A tenant table read by work outside every scope and every request:
     * `empty` sees no row (as with no tenant), `fail` throws
     * TenantScopeMissingError (UNSCOPED_TENANT_READS).
     */
    unscopedReads?: 'empty' | 'fail';
    /** The most of `app`'s connections one tenant holds at once; unset, all of them. */
    tenantConnections?: number;
  }): Promise<Pool>;

  /**
   * The tenant's rows of `table` whose words match `query` (a tsquery), for a
   * FROM: one row, their `ids` newest first and whether they are `complete`
   * (all of them when no more than `most` match, else the newest `newest`).
   * For a table with a GIN index on (tenant_id, its tsvector), of the rows
   * that index holds.
   */
  matching(
    table: string,
    query: SQL,
    limits: { newest: number; most: number },
  ): SQL;

  /**
   * After the migrations, as the tables' owner, in the migration's
   * transaction: puts the wall in place where the migrations can't, for the
   * app's role `app`, and refuses (throws) when any tenant table lacks it.
   */
  secure(
    owner: ClientBase,
    settings: { app: string; log: (line: string) => void },
  ): Promise<void>;

  /** A new tenant's own storage, in the transaction that adds its row. */
  provision(db: Database, tenantId: string): Promise<void>;
}

/** The isolation this app uses. */
export const isolation: TenantIsolation = rowLevelSecurity;
