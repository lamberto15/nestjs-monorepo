import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNull, lt } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import {
  type AiActionRow,
  type AiActionStatus,
  aiActions,
} from './ai.tables.js';

type NewAction = typeof aiActions.$inferInsert;

/** Queries for human-in-the-loop AI write proposals (`ai_actions`). */
@Injectable()
export class AiActionsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async insert(values: NewAction): Promise<AiActionRow> {
    const [row] = await this.db.insert(aiActions).values(values).returning();
    return row!;
  }

  async findById(
    id: string,
    ownerKey: string,
  ): Promise<AiActionRow | undefined> {
    const [row] = await this.db
      .select()
      .from(aiActions)
      .where(and(eq(aiActions.id, id), eq(aiActions.ownerKey, ownerKey)));
    return row;
  }

  async findByIds(
    ids: readonly string[],
    ownerKey: string,
  ): Promise<AiActionRow[]> {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(aiActions)
      .where(
        and(inArray(aiActions.id, [...ids]), eq(aiActions.ownerKey, ownerKey)),
      );
  }

  /**
   * Atomically claims an unexpired pending proposal by stamping `decidedAt` so
   * concurrent Approve/Deny clicks can never execute the same action twice.
   */
  async claimPending(
    id: string,
    ownerKey: string,
    now: Date,
  ): Promise<AiActionRow | undefined> {
    const [row] = await this.db
      .update(aiActions)
      .set({ decidedAt: now })
      .where(
        and(
          eq(aiActions.id, id),
          eq(aiActions.ownerKey, ownerKey),
          eq(aiActions.status, 'pending'),
          isNull(aiActions.decidedAt),
          gt(aiActions.expiresAt, now),
        ),
      )
      .returning();
    return row;
  }

  /**
   * Releases an in-flight claim back to `pending` when execution failed due to
   * a recoverable step-up gate (`reauthentication_required`), so the retry after
   * re-authentication can claim and execute the same proposal.
   */
  async releaseClaim(id: string, ownerKey: string): Promise<void> {
    await this.db
      .update(aiActions)
      .set({ decidedAt: null })
      .where(
        and(
          eq(aiActions.id, id),
          eq(aiActions.ownerKey, ownerKey),
          eq(aiActions.status, 'pending'),
        ),
      );
  }

  async finish(
    id: string,
    ownerKey: string,
    status: Exclude<AiActionStatus, 'pending'>,
    result: Record<string, unknown> | null,
    decidedAt: Date,
  ): Promise<AiActionRow | undefined> {
    const [row] = await this.db
      .update(aiActions)
      .set({ status, result, decidedAt })
      .where(and(eq(aiActions.id, id), eq(aiActions.ownerKey, ownerKey)))
      .returning();
    return row;
  }

  async deleteBefore(before: Date, limit: number): Promise<number> {
    const rows = await this.db
      .delete(aiActions)
      .where(
        inArray(
          aiActions.id,
          this.db
            .select({ id: aiActions.id })
            .from(aiActions)
            .where(lt(aiActions.createdAt, before))
            .limit(limit),
        ),
      )
      .returning({ id: aiActions.id });
    return rows.length;
  }

  async ofOwner(
    ownerKey: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<AiActionRow[]> {
    return this.db
      .select()
      .from(aiActions)
      .where(
        and(
          eq(aiActions.ownerKey, ownerKey),
          cursor ? lt(aiActions.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(aiActions.id))
      .limit(limit);
  }

  async deleteAllByOwner(ownerKey: string): Promise<void> {
    await this.db.delete(aiActions).where(eq(aiActions.ownerKey, ownerKey));
  }
}
