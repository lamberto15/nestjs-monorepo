import type {
  WebhookClaimedDelivery,
  WebhookClaimRequest,
  WebhooksStorage,
} from '@nestjs/webhooks';
import { fromDrizzle, PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
} from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { deleteInBatches } from '../../core/database/batches.js';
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

const {
  nextAttemptAt,
  createdAt,
  completedAt,
  id,
  messageId,
  endpointId,
  leaseUntil,
  status,
} = storeDeliveries;
/** The most overdue first: the package's order, and its index `deliveries_due`. */
const byDue = [nextAttemptAt, createdAt, id];

/**
 * The package's store with two methods replaced. Custom: its
 * `claimDeliveries()` takes the most overdue deliveries whoever they go to,
 * so the backlog of one endpoint that never answers fills every batch of
 * every worker. This one takes at most PER_ENDPOINT of an endpoint, counting
 * those a worker holds already, and goes on to the other endpoints. The rest
 * is the package's claim: the order, the lease, what is returned.
 *
 * Its `pruneDeliveries()` deletes all that is old in one transaction, which
 * ends by comparing every message with every delivery: with millions, past
 * the statement timeout, so nothing goes and the next night has more. This
 * one goes a batch at a time.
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

  /** Retention: the deliveries that finished before `before` (epoch ms), the oldest first; how many went. */
  override pruneDeliveries(before: number, limit?: number) {
    return this.deleteDeliveries(
      and(ne(status, 'pending'), lt(completedAt, before))!,
      completedAt,
      limit,
    );
  }

  /** Every delivery of an API client, pending ones too: an erased tenant's. */
  deleteDeliveriesOf(clientId: string) {
    return this.deleteDeliveries(
      eq(storeDeliveries.tenant, clientId),
      createdAt,
    );
  }

  /**
   * A batch a transaction: the deliveries (their attempts cascade), then
   * those of their messages with no other delivery. No message is ever
   * stored without one, so none is missed. `by` is the index's order: it
   * gives the batch without reading the table.
   */
  private deleteDeliveries(which: SQL, by: PgColumn, limit?: number) {
    return deleteInBatches(
      (rows) =>
        this.db.transaction(async (tx) => {
          const batch = tx
            .select({ id })
            .from(storeDeliveries)
            .where(which)
            .orderBy(by)
            .limit(rows)
            // One being retried by hand is waited for, then no longer finished.
            .for('update');
          const gone = await tx
            .delete(storeDeliveries)
            .where(inArray(id, batch))
            .returning({ messageId });
          await tx.delete(storeMessages).where(
            and(
              inArray(
                storeMessages.id,
                gone.map((row) => row.messageId),
              ),
              notExists(
                tx
                  .select({ id })
                  .from(storeDeliveries)
                  .where(eq(messageId, storeMessages.id)),
              ),
            ),
          );
          return gone.length;
        }),
      limit,
    );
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
