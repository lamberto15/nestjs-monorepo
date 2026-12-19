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

/**
 * The tenant's feed of public events (README.md): written in the worker
 * from the outbox, one position each, and read after a cursor, each event
 * shown only to who may read its subject.
 */
@Injectable()
export class FeedService {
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
    if (!currentTenantScope()?.tenantId) return;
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
    await this.txHost.withTransaction(() =>
      Promise.resolve(
        ctx.processInTransaction(this.txHost.tx, () =>
          this.append({
            id: ctx.message.id,
            type: definition.event.type,
            data,
            occurredAt,
          }),
        ),
      ),
    );
  }

  /**
   * Appends an event in the caller's transaction, at the next position.
   * The position is locked until that transaction ends: a later writer
   * takes the next one only after this commits, so no reader ever sees a
   * position before the ones below it.
   */
  async append(event: {
    id: string;
    type: string;
    data: Record<string, unknown>;
    occurredAt: Date;
  }) {
    const position = await this.repository.nextPosition();
    await this.repository.insert({ ...event, position });
    return position;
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
