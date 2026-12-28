import { TransactionHost } from '@nestjs-cls/transactional';
import { BadRequestException, GoneException, Injectable } from '@nestjs/common';
import {
  NonRetryableMessageError,
  type OutboxHandlerContext,
} from '@nestjs/outbox';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal } from '../../iam/auth/principal.js';
import { WebhookCatalog } from '../webhooks/webhook-catalog.js';
import {
  publicData,
  readableAs,
  type WebhookEvent,
} from '../webhooks/webhook-events.js';
import type { FeedQuery } from './feed.schemas.js';
import { FeedRepository } from './feed.repository.js';

interface FeedEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
  occurredAt: Date;
}

interface Delivery {
  event: FeedEvent;
  ctx: OutboxHandlerContext;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** Events of one transaction at most: each is a query of the inbox before the head's lock. */
const MAX_BATCH = 100;

/**
 * The tenant's feed of public events (README.md): written in the worker
 * from the outbox, one position each, and read after a cursor, each event
 * shown only to who may read its subject.
 */
@Injectable()
export class FeedService {
  /** By tenant, what waits for its next transaction; no entry when none is written. */
  private readonly waiting = new Map<string, Delivery[]>();

  constructor(
    private readonly repository: FeedRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly catalog: WebhookCatalog,
    private readonly access: AccessService,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * An event the outbox relays (FeedRelay), in its tenant: appended once
   * (the inbox commits with the row). An event outside any tenant has no
   * feed.
   */
  async record(
    definition: WebhookEvent,
    payload: unknown,
    ctx: OutboxHandlerContext,
  ) {
    const tenantId = currentTenantScope()?.tenantId;
    if (!tenantId) return;
    const occurredAt = new Date(ctx.message.createdAt);
    const data = publicData(
      definition,
      this.encryption.withoutEncrypted(payload),
      { id: ctx.message.id, occurredAt },
    );
    if (!data) {
      throw new NonRetryableMessageError(
        `The payload of ${definition.event.type} doesn't match its data schema.`,
      );
    }
    const event = {
      id: ctx.message.id,
      type: definition.event.type,
      data,
      occurredAt,
    };
    await new Promise<void>((resolve, reject) => {
      const delivery = { event, ctx, resolve, reject };
      const waiting = this.waiting.get(tenantId);
      if (waiting) waiting.push(delivery);
      else {
        const first = [delivery];
        this.waiting.set(tenantId, first);
        void this.drain(tenantId, first);
      }
    });
  }

  /**
   * Appends events in the caller's transaction, at the next positions, in
   * their order. The positions are locked until that transaction ends: a
   * later writer takes the next one only after this commits, so no reader
   * ever sees a position before the ones below it.
   */
  async append(events: FeedEvent[]) {
    const first = await this.repository.nextPositions(events.length);
    await this.repository.insert(
      events.map((event, index) => ({ ...event, position: first + index })),
    );
  }

  /**
   * A tenant's feed takes one transaction at a time, so what arrives while
   * this process writes one waits, and goes together in the next: the more
   * there is to write, the more each carries.
   */
  private async drain(tenantId: string, waiting: Delivery[]) {
    while (waiting.length > 0) {
      const batch = waiting.splice(0, MAX_BATCH);
      try {
        await this.commit(batch);
        for (const { resolve } of batch) resolve();
      } catch (error) {
        if (batch.length === 1) batch[0]!.reject(error);
        else {
          // One of them failed them all: each alone, so only that one is tried again.
          for (const delivery of batch) {
            await this.commit([delivery]).then(
              delivery.resolve,
              delivery.reject,
            );
          }
        }
      }
    }
    this.waiting.delete(tenantId);
  }

  private commit(batch: Delivery[]) {
    return this.txHost.withTransaction(async () => {
      const fresh: FeedEvent[] = [];
      for (const { event, ctx } of batch) {
        await ctx.processInTransaction(this.txHost.tx, () => {
          fresh.push(event);
        });
      }
      // Last: it takes the head's lock.
      if (fresh.length > 0) await this.append(fresh);
    });
  }

  /**
   * The events after `cursor` that `user` may read, redacted. Positions
   * have no gap, so the first one after the cursor is `cursor + 1`, unless
   * the sweep took it (410: start over). The cursor moves past the events
   * the user may not read (or outside `options.types`) too.
   */
  async read(
    user: Principal,
    { cursor, limit }: FeedQuery,
    options?: { types?: readonly string[] },
  ) {
    // The head first: every position up to it had committed, so an empty
    // page below it means they were swept, not that they are yet to come.
    const head = await this.repository.head();
    const read = await this.repository.after(cursor ?? 0, limit);
    // Never past a hole: what fills it would appear behind the next cursor.
    const rows = read.filter(
      (row, index) => row.position === read[0]!.position + index,
    );
    if (cursor !== undefined) {
      if (cursor > head) {
        throw new BadRequestException({
          code: 'feed_cursor_unknown',
          message:
            'This cursor is not one of this feed: start over without it.',
        });
      }
      if (rows.length > 0 ? rows[0]!.position !== cursor + 1 : head > cursor) {
        throw new GoneException({
          code: 'feed_cursor_expired',
          message:
            'Events after this cursor are no longer kept: reload what you show, then read the feed without a cursor.',
        });
      }
    }
    const allowedTypes = options?.types ? new Set(options.types) : undefined;
    const items = [];
    for (const row of rows) {
      if (allowedTypes && !allowedTypes.has(row.type)) {
        continue;
      }
      // A type no module declares any more is no one's to read.
      const definition = this.catalog.find(row.type);
      const readable = definition && readableAs(definition, row.data);
      if (
        !definition ||
        !(await this.access.can(user, 'read', definition.subject, readable))
      ) {
        continue;
      }
      items.push({
        id: row.id,
        cursor: String(row.position),
        type: row.type,
        subject: definition.subject,
        occurredAt: row.occurredAt,
        data: await this.access.redact(
          user,
          'read',
          definition.subject,
          row.data,
          readable,
        ),
      });
    }
    return {
      items,
      nextCursor: String(rows.at(-1)?.position ?? cursor ?? head),
      hasMore: read.length === limit,
    };
  }
}
