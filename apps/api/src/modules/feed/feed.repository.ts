import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { asc, gt, inArray, lt, lte, max, sql } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { feedEvents, feedHeads } from './feed.tables.js';

/**
 * The feed's queries, in the caller's tenant and transaction
 * (`@InjectTransaction()`).
 */
@Injectable()
export class FeedRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /**
   * Takes the tenant's next `count` positions and gives the first: its head
   * row stays locked until the caller's transaction ends, so the next writer
   * waits for this one's commit (or rollback, which gives them back).
   */
  async nextPositions(count: number) {
    const [row] = await this.db
      .insert(feedHeads)
      .values({ position: count })
      .onConflictDoUpdate({
        target: feedHeads.tenantId,
        set: { position: sql`${feedHeads.position} + ${count}` },
      })
      .returning({ position: feedHeads.position });
    return row!.position - count + 1;
  }

  async insert(rows: Omit<typeof feedEvents.$inferInsert, 'tenantId'>[]) {
    await this.db.insert(feedEvents).values(rows);
  }

  /** The last position taken; 0 before the first. */
  async head() {
    const [row] = await this.db
      .select({ position: feedHeads.position })
      .from(feedHeads);
    return row?.position ?? 0;
  }

  /** The events after a position, in order. */
  after(position: number, limit: number) {
    return this.db
      .select()
      .from(feedEvents)
      .where(gt(feedEvents.position, position))
      .orderBy(asc(feedEvents.position))
      .limit(limit);
  }

  /** The last position of an event older than `before`, if any. */
  async lastPositionBefore(before: Date) {
    const [row] = await this.db
      .select({ position: max(feedEvents.position) })
      .from(feedEvents)
      .where(lt(feedEvents.occurredAt, before));
    return row?.position ?? undefined;
  }

  /** Deletes up to `limit` of the oldest events up to a position: how many went. */
  async deleteThrough(position: number, limit: number) {
    const rows = await this.db
      .delete(feedEvents)
      .where(
        inArray(
          feedEvents.id,
          this.db
            .select({ id: feedEvents.id })
            .from(feedEvents)
            .where(lte(feedEvents.position, position))
            .orderBy(asc(feedEvents.position))
            .limit(limit),
        ),
      )
      .returning({ id: feedEvents.id });
    return rows.length;
  }
}
