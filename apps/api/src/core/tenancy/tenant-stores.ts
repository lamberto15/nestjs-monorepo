import { DiscoveryService } from '@nestjs/core';

/**
 * A tenant's rows that a module keeps outside the tables `tenantTable()`
 * declares (a package's own store: the webhook endpoints): what a tenant's
 * move to a server of its own carries for that module
 * (modules/tenant-move), its rows in the clear inside the encrypted archive.
 * Every method runs in the tenant's scope. The module marks its provider
 * `@TenantStore('<name>')`, found by discovery: no list kept anywhere.
 *
 * ```ts
 * @TenantStore('webhook_endpoints')
 * @Injectable()
 * export class WebhookEndpointsMove implements TenantStoreRows { … }
 * ```
 */
export interface TenantStoreRows {
  /** The tenant's rows on this server. */
  rows(tenantId: string): Promise<object[]>;
  /**
   * Writes the archive's rows on this server, once the tenant's tables are
   * in. Run again, it writes only what is missing. A row that isn't the
   * tenant's is refused (an Error).
   */
  restore(tenantId: string, rows: unknown[]): Promise<void>;
  /** How many of the tenant's rows this server holds: the import's check. */
  count(tenantId: string): Promise<number>;
}

/** Marks the provider of a tenant's rows outside its tables, by its name in the archive. */
export const TenantStore = DiscoveryService.createDecorator<string>();
