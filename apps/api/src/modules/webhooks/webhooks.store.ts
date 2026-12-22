import type {
  WebhookClaimedDelivery,
  WebhookClaimRequest,
  WebhooksStorage,
} from '@nestjs/webhooks';
import { fromDrizzle, PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import { and, eq, inArray, isNull, lte, notInArray, or } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { afterKey } from '../../core/tenancy/table-paging.js';
import {
  deliveryColumns,
  storeDeliveries,
  storeEndpoints,
  storeMessages,
} from './webhook-store.view.js';

/** The deliveries of one endpoint that all the workers together hold at a time. */
const PER_ENDPOINT = 2;

const { nextAttemptAt, createdAt, id, endpointId, leaseUntil, status } =
  storeDeliveries;
/** The most overdue first: the package's order, and its index `deliveries_due`. */
const byDue = [nextAttemptAt, createdAt, id];

/**
 * The package's store with one method replaced. Custom: its
 * `claimDeliveries()` takes the most overdue deliveries whoever they go to,
 * so the backlog of one endpoint that never answers fills every batch of
 * every worker. This one takes at most PER_ENDPOINT of an endpoint, counting
 * those a worker holds already, and goes on to the other endpoints. The rest
 * is the package's claim: the order, the lease, what is returned.
 */
export class FairWebhookStore extends PostgresWebhookStore {
  constructor(
    private readonly db: Database,
    storage: WebhooksStorage,
  ) {
    super({ executor: fromDrizzle(db), migrate: false }, storage);
  }

  override async claimDeliveries(request: WebhookClaimRequest) {
    const { now, limit } = request;
    const claimed: WebhookClaimedDelivery[] = [];
    const held = new Map<string, number>();
    const full = new Set<string>();
    const free: string[] = [];
    for await (const row of this.due(now, limit, full)) {
      // One switched off or deleted is sent nothing: its deliveries fail at once, all of them may go.
      if (row.enabled) {
        const count = (held.get(row.endpointId) ?? 0) + 1;
        held.set(row.endpointId, count);
        if (count === PER_ENDPOINT) full.add(row.endpointId);
      }
      if (row.leaseUntil !== null && row.leaseUntil > now) continue;
      free.push(row.id);
      if (claimed.length + free.length < limit) continue;
      claimed.push(...(await this.lease(free.splice(0), request)));
      if (claimed.length === limit) return claimed;
    }
    if (free.length > 0) claimed.push(...(await this.lease(free, request)));
    return claimed;
  }

  /**
   * What is due, leased or not, the most overdue first, `page` rows a query,
   * without the endpoints in `full` (the caller adds to it on the way).
   * shortcut: it reads past a full endpoint's whole backlog (100 000
   * deliveries: 25 ms), an index on (endpoint_id, next_attempt_at) when one holds millions.
   */
  private async *due(now: number, page: number, full: ReadonlySet<string>) {
    let after: unknown[] | undefined;
    for (;;) {
      const rows = await this.db
        .select({
          nextAttemptAt,
          createdAt,
          id,
          endpointId,
          leaseUntil,
          enabled: storeEndpoints.enabled,
        })
        .from(storeDeliveries)
        .leftJoin(storeEndpoints, eq(storeEndpoints.id, endpointId))
        .where(
          and(
            eq(status, 'pending'),
            lte(nextAttemptAt, now),
            after && afterKey(byDue, after),
            notInArray(endpointId, [...full]),
          ),
        )
        .orderBy(...byDue)
        .limit(page);
      for (const row of rows) if (!full.has(row.endpointId)) yield row;
      const last = rows.at(-1);
      if (!last || rows.length < page) return;
      after = [last.nextAttemptAt, last.createdAt, last.id];
    }
  }

  /** Leases those still free: another worker may have been faster. */
  private async lease(
    ids: string[],
    { owner, now, leaseMs }: WebhookClaimRequest,
  ) {
    const free = this.db
      .select({ id })
      .from(storeDeliveries)
      .where(
        and(
          inArray(id, ids),
          eq(status, 'pending'),
          lte(nextAttemptAt, now),
          or(isNull(leaseUntil), lte(leaseUntil, now)),
        ),
      )
      .for('update', { skipLocked: true });
    const delivery = this.db.$with('delivery').as(
      this.db
        .update(storeDeliveries)
        .set({ leaseOwner: owner, leaseUntil: now + leaseMs })
        .where(inArray(id, free))
        .returning(deliveryColumns),
    );
    const rows = await this.db
      .with(delivery)
      .select()
      .from(delivery)
      .innerJoin(storeMessages, eq(storeMessages.id, delivery.messageId))
      .orderBy(delivery.nextAttemptAt, delivery.createdAt, delivery.id);
    return rows.map((row) => ({
      delivery: row.delivery,
      message: row.messages,
    })) as WebhookClaimedDelivery[];
  }
}
