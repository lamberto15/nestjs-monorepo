import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, inArray, lt, or } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import {
  type AiMessageRow,
  type AiThreadRow,
  aiMessages,
  aiThreads,
} from './ai.tables.js';

type NewMessage = typeof aiMessages.$inferInsert;

export interface ThreadCursor {
  lastMessageAt: Date;
  id: string;
}

/**
 * Queries for persisted AI assistant conversation threads and their messages,
 * always scoped to the active tenant transaction and the thread owner.
 */
@Injectable()
export class AiThreadsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async createThread(ownerKey: string, title = ''): Promise<AiThreadRow> {
    const [row] = await this.db
      .insert(aiThreads)
      .values({ ownerKey, title })
      .returning();
    return row!;
  }

  async findThread(
    id: string,
    ownerKey: string,
  ): Promise<AiThreadRow | undefined> {
    const [row] = await this.db
      .select()
      .from(aiThreads)
      .where(and(eq(aiThreads.id, id), eq(aiThreads.ownerKey, ownerKey)));
    return row;
  }

  /**
   * Lists the owner's threads, most recently active first, using keyset
   * pagination on `(lastMessageAt, id)`. Returns up to `limit + 1` rows so the
   * caller can tell whether a next page exists.
   */
  async listThreads(
    ownerKey: string,
    cursor: ThreadCursor | undefined,
    limit: number,
  ): Promise<AiThreadRow[]> {
    const after = cursor
      ? or(
          lt(aiThreads.lastMessageAt, cursor.lastMessageAt),
          and(
            eq(aiThreads.lastMessageAt, cursor.lastMessageAt),
            lt(aiThreads.id, cursor.id),
          ),
        )
      : undefined;
    return this.db
      .select()
      .from(aiThreads)
      .where(and(eq(aiThreads.ownerKey, ownerKey), after))
      .orderBy(desc(aiThreads.lastMessageAt), desc(aiThreads.id))
      .limit(limit + 1);
  }

  async updateThread(
    id: string,
    ownerKey: string,
    values: Partial<Pick<AiThreadRow, 'title' | 'lastMessageAt'>>,
  ): Promise<AiThreadRow | undefined> {
    const [row] = await this.db
      .update(aiThreads)
      .set(values)
      .where(and(eq(aiThreads.id, id), eq(aiThreads.ownerKey, ownerKey)))
      .returning();
    return row;
  }

  async deleteThread(id: string, ownerKey: string): Promise<boolean> {
    const rows = await this.db
      .delete(aiThreads)
      .where(and(eq(aiThreads.id, id), eq(aiThreads.ownerKey, ownerKey)))
      .returning({ id: aiThreads.id });
    return rows.length > 0;
  }

  /** Returns up to the latest `limit` messages of a thread in chronological order. */
  async listMessages(
    threadId: string,
    limit?: number,
  ): Promise<AiMessageRow[]> {
    if (limit !== undefined) {
      const recent = await this.db
        .select()
        .from(aiMessages)
        .where(eq(aiMessages.threadId, threadId))
        .orderBy(desc(aiMessages.id))
        .limit(limit);
      return recent.reverse();
    }
    return this.db
      .select()
      .from(aiMessages)
      .where(eq(aiMessages.threadId, threadId))
      .orderBy(asc(aiMessages.id));
  }

  async appendMessages(rows: NewMessage[]): Promise<AiMessageRow[]> {
    if (rows.length === 0) return [];
    return this.db.insert(aiMessages).values(rows).returning();
  }

  async findMessage(
    threadId: string,
    messageId: string,
  ): Promise<AiMessageRow | undefined> {
    const [row] = await this.db
      .select()
      .from(aiMessages)
      .where(
        and(eq(aiMessages.threadId, threadId), eq(aiMessages.id, messageId)),
      );
    return row;
  }

  /** Deletes every message in `threadId` created after `messageId` (UUIDv7 order). */
  async deleteMessagesAfter(
    threadId: string,
    messageId: string,
  ): Promise<number> {
    const rows = await this.db
      .delete(aiMessages)
      .where(
        and(eq(aiMessages.threadId, threadId), gt(aiMessages.id, messageId)),
      )
      .returning({ id: aiMessages.id });
    return rows.length;
  }

  /** Deletes up to `limit` threads inactive before `before` (messages cascade). */
  async deleteInactive(before: Date, limit: number): Promise<number> {
    const rows = await this.db
      .delete(aiThreads)
      .where(
        inArray(
          aiThreads.id,
          this.db
            .select({ id: aiThreads.id })
            .from(aiThreads)
            .where(lt(aiThreads.lastMessageAt, before))
            .limit(limit),
        ),
      )
      .returning({ id: aiThreads.id });
    return rows.length;
  }

  /** A page of the owner's threads for personal-data export, newest first. */
  async threadsOfOwner(
    ownerKey: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<AiThreadRow[]> {
    return this.db
      .select()
      .from(aiThreads)
      .where(
        and(
          eq(aiThreads.ownerKey, ownerKey),
          cursor ? lt(aiThreads.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(aiThreads.id))
      .limit(limit);
  }

  /** Deletes every thread (and cascading messages) owned by `ownerKey`. */
  async deleteAllByOwner(ownerKey: string): Promise<void> {
    await this.db.delete(aiThreads).where(eq(aiThreads.ownerKey, ownerKey));
  }
}
