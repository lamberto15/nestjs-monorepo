import { createHash } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  NonRetryableMessageError,
  type OutboxHandlerContext,
} from '@nestjs/outbox';
import { type NewWebhookMessage, Webhooks } from '@nestjs/webhooks';
import type {
  Database,
  DatabaseTransactions,
} from '../../core/database/database.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { OutboxWake } from '../../core/outbox/outbox-wake.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { ClientPrincipal } from '../../iam/auth/principal.js';
import { publicData, readableAs, type WebhookEvent } from './webhook-events.js';
import { WebhooksRepository } from './webhooks.repository.js';

/**
 * Turns a module's domain event into webhooks (`WebhooksModule.forFeature()`):
 * in the worker, in the event's tenant, one message per API client of that
 * tenant that has an endpoint and may `read` the event's subject with its
 * public `data` as the record, redacted to the fields the client may read.
 * A record's event also needs the client to own the record or to have the
 * `tenant` scope (`PUT /access/clients/{id}/webhook-scope`, default `own`).
 * The package fans each message out to the client's subscribed endpoints
 * after the commit. An event outside any tenant reaches no client.
 */
@Injectable()
export class WebhookPublisher {
  constructor(
    private readonly repository: WebhooksRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly webhooks: Webhooks<Database>,
    private readonly wake: OutboxWake,
    private readonly access: AccessService,
    private readonly encryption: EncryptionService,
  ) {}

  async publish(
    definition: WebhookEvent,
    payload: unknown,
    ctx: OutboxHandlerContext,
  ) {
    const tenantId = currentTenantScope()?.tenantId;
    if (!tenantId) return;
    const type = definition.event.type;
    const source = this.encryption.withoutEncrypted(payload);
    const meta = {
      id: ctx.message.id,
      occurredAt: new Date(ctx.message.createdAt),
    };
    const data = publicData(definition, source, meta);
    if (!data) {
      throw new NonRetryableMessageError(
        `The payload of ${type} doesn't match its webhook's data schema.`,
      );
    }
    const messages: NewWebhookMessage[] = [];
    const row = readableAs(definition, data);
    const addressee = (
      definition.to as ((payload: unknown) => string | undefined) | undefined
    )?.(source);
    const wide = definition.record
      ? await this.repository.tenantScopedClientIds()
      : new Set();
    // A record's owner is `client:<id>`: its own client always hears it; the
    // others only with the `tenant` scope (and only what their role reads).
    const owner = definition.record
      ? (data as { ownerId?: unknown }).ownerId
      : undefined;
    for (const client of await this.repository.subscribers()) {
      if (
        definition.record &&
        owner !== `client:${client.id}` &&
        !wide.has(client.id)
      ) {
        continue;
      }
      if (definition.to) {
        // Its own message: no one else hears it, and it needs no permission.
        if (client.id !== addressee) continue;
        messages.push({
          type,
          tenant: client.id,
          data,
          id: `msg_${createHash('sha256').update(`${ctx.message.id}:${client.id}`).digest('hex').slice(0, 32)}`,
        });
        continue;
      }
      const principal: ClientPrincipal = {
        kind: 'client',
        ...client,
        tenantId,
      };
      if (!(await this.access.can(principal, 'read', definition.subject, row)))
        continue;
      messages.push({
        type,
        tenant: client.id,
        data: await this.access.redact(
          principal,
          'read',
          definition.subject,
          data,
          row,
        ),
        // The same event to the same client is the same webhook-id, whatever retries.
        id: `msg_${createHash('sha256').update(`${ctx.message.id}:${client.id}`).digest('hex').slice(0, 32)}`,
      });
    }
    if (messages.length === 0) return;
    await this.txHost.withTransaction(() =>
      Promise.resolve(
        ctx.processInTransaction(this.txHost.tx, () =>
          this.webhooks.dispatch(this.txHost.tx, messages),
        ),
      ),
    );
    this.wake.announce();
  }
}
