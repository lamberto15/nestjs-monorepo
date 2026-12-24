import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import type { WebhookEndpointRecord } from '@nestjs/webhooks';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  lt,
  lte,
  min,
  notExists,
  sql,
} from 'drizzle-orm';
import { DELETE_BATCH } from '../../core/database/batches.js';
import type { Database } from '../../core/database/database.js';
import type { ListQuery } from '../../core/http/list-query.js';
import {
  countPage,
  pageOffset,
  pageOrder,
  toPage,
} from '../../core/http/pagination.js';
import { apiClientRoles } from '../../iam/access/access.tables.js';
import { apiClients } from '../../iam/auth/auth.tables.js';
import {
  DELIVERY_LIST,
  deliveryColumns,
  storeDeliveries,
  storeEndpoints,
} from './webhook-store.view.js';
import {
  webhookClientScopes,
  webhookDeliveryRequests,
  type WebhookScope,
} from './webhooks.tables.js';

/**
 * The outgoing webhooks' queries: the API clients they belong to, their
 * scope, and the deliveries and recorded requests read from the package's
 * store (webhook-store.view.ts). The transaction is the caller's (the
 * ambient one, `@InjectTransaction()`), and so is the tenant it runs in.
 */
@Injectable()
export class WebhooksRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /** When the longest-waiting delivery never yet tried fell due (epoch ms), or null. */
  async oldestUntriedDueAt(now: number) {
    const [row] = await this.db
      .select({ at: min(storeDeliveries.nextAttemptAt) })
      .from(storeDeliveries)
      .where(
        and(
          eq(storeDeliveries.status, 'pending'),
          eq(storeDeliveries.attempts, 0),
          lte(storeDeliveries.nextAttemptAt, now),
        ),
      );
    return row?.at ?? null;
  }

  async findClient(id: string) {
    const [client] = await this.db
      .select({ id: apiClients.id, name: apiClients.name })
      .from(apiClients)
      .where(eq(apiClients.id, id));
    return client;
  }

  /** Every role the client was granted, ended grants too. */
  async roleIdsOfClient(clientId: string) {
    const rows = await this.db
      .select({ roleId: apiClientRoles.roleId })
      .from(apiClientRoles)
      .where(eq(apiClientRoles.clientId, clientId));
    return rows.map((row) => row.roleId);
  }

  /** The tenant's API clients, ids only. */
  async clientIds() {
    const rows = await this.db.select({ id: apiClients.id }).from(apiClients);
    return rows.map((row) => row.id);
  }

  /** The tenant's active API clients that have at least one endpoint. */
  async subscribers() {
    const clients = await this.db
      .select({ id: apiClients.id, name: apiClients.name })
      .from(apiClients)
      .where(eq(apiClients.active, true));
    if (clients.length === 0) return [];
    const withEndpoints = await this.db
      .selectDistinct({ tenant: storeEndpoints.tenant })
      .from(storeEndpoints)
      .where(
        inArray(
          storeEndpoints.tenant,
          clients.map((client) => client.id),
        ),
      );
    const ids = new Set(withEndpoints.map((row) => row.tenant));
    return clients.filter((client) => ids.has(client.id));
  }

  async scopeOf(clientId: string): Promise<WebhookScope | undefined> {
    const [row] = await this.db
      .select({ scope: webhookClientScopes.scope })
      .from(webhookClientScopes)
      .where(eq(webhookClientScopes.clientId, clientId));
    return row?.scope;
  }

  /** The clients of this tenant whose scope is `tenant`. */
  async tenantScopedClientIds() {
    const rows = await this.db
      .select({ clientId: webhookClientScopes.clientId })
      .from(webhookClientScopes)
      .where(and(eq(webhookClientScopes.scope, 'tenant')));
    return new Set(rows.map((row) => row.clientId));
  }

  async saveScope(clientId: string, scope: WebhookScope) {
    await this.db
      .insert(webhookClientScopes)
      .values({ clientId, scope })
      .onConflictDoUpdate({
        target: [webhookClientScopes.tenantId, webhookClientScopes.clientId],
        set: { scope, updatedAt: new Date() },
      });
  }

  async deleteScope(clientId: string) {
    await this.db
      .delete(webhookClientScopes)
      .where(eq(webhookClientScopes.clientId, clientId));
  }

  /** The client's deliveries, newest first, cursor-paged (DELIVERY_LIST). */
  async deliveriesPage(clientId: string, query: ListQuery) {
    const mine = eq(storeDeliveries.tenant, clientId);
    const [rows, total] = await Promise.all([
      this.db
        .select({ ...deliveryColumns, ...DELIVERY_LIST.sortSelect(query) })
        .from(storeDeliveries)
        .where(and(mine, DELIVERY_LIST.where(query, storeDeliveries.id)))
        .orderBy(...pageOrder(storeDeliveries.id, query))
        .limit(query.limit + 1)
        .offset(pageOffset(query)),
      countPage(
        this.db,
        storeDeliveries,
        and(mine, DELIVERY_LIST.where(query)),
        query,
      ),
    ]);
    return toPage(rows, query, total);
  }

  /** The request last sent for a delivery (webhook.transport.ts records it). */
  async lastRequestOf(deliveryId: string) {
    const [request] = await this.db
      .select()
      .from(webhookDeliveryRequests)
      .where(eq(webhookDeliveryRequests.deliveryId, deliveryId));
    return request;
  }

  /**
   * The endpoints, of every tenant, with a secret that does not start with
   * `prefix`, in id order after `after`: what is not under the current key.
   */
  endpointsNotUnder(prefix: string, after: string, limit: number) {
    return this.db
      .select({ id: storeEndpoints.id, secrets: storeEndpoints.secrets })
      .from(storeEndpoints)
      .where(
        and(
          gt(storeEndpoints.id, after),
          sql`jsonb_path_exists(${storeEndpoints.secrets}, '$[*].secret ? (!(@ starts with $prefix))', jsonb_build_object('prefix', ${prefix}::text))`,
        ),
      )
      .orderBy(asc(storeEndpoints.id))
      .limit(limit);
  }

  /** Writes an endpoint's secrets where they still are the ones read: a rotation in between wins. Whether it wrote. */
  async replaceSecrets(
    { id, secrets }: Pick<WebhookEndpointRecord, 'id' | 'secrets'>,
    next: WebhookEndpointRecord['secrets'],
  ) {
    const written = await this.db
      .update(storeEndpoints)
      .set({ secrets: next })
      .where(
        and(eq(storeEndpoints.id, id), eq(storeEndpoints.secrets, secrets)),
      )
      .returning({ id: storeEndpoints.id });
    return written.length === 1;
  }

  /**
   * The recorded requests (of every tenant, across tenants) whose delivery is
   * gone, among those of deliveries made before `before` (epoch ms); how many
   * went. The package's ids start with their time (`dlv_<UUIDv7>`), so the
   * newer rows, nearly the whole table, are not read. A page of ids first,
   * then only those are looked for among the deliveries: in one statement
   * PostgreSQL expects hardly any to be gone, and reads all the deliveries.
   */
  async deleteOrphanRequests(before: number, limit = DELETE_BATCH) {
    const { deliveryId } = webhookDeliveryRequests;
    const old = lt(deliveryId, `dlv_${before.toString(16).padStart(12, '0')}`);
    let total = 0;
    let after = '';
    for (;;) {
      const page = await this.db
        .select({ id: deliveryId })
        .from(webhookDeliveryRequests)
        .where(and(gt(deliveryId, after), old))
        .orderBy(asc(deliveryId))
        .limit(limit);
      const last = page.at(-1);
      if (!last) return total;
      const deleted = await this.db
        .delete(webhookDeliveryRequests)
        .where(
          and(
            inArray(
              deliveryId,
              page.map((row) => row.id),
            ),
            notExists(
              this.db
                .select({ id: storeDeliveries.id })
                .from(storeDeliveries)
                .where(eq(storeDeliveries.id, deliveryId)),
            ),
          ),
        )
        .returning({ id: deliveryId });
      total += deleted.length;
      if (page.length < limit) return total;
      after = last.id;
    }
  }
}
