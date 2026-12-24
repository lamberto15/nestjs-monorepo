import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';
import { PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import { deleteInBatches } from '../../core/database/batches.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { webhooksConfig } from './webhooks.config.js';
import { WebhooksRepository } from './webhooks.repository.js';

/**
 * Deletes outgoing deliveries that succeeded or failed for good more than
 * WEBHOOKS_DELIVERY_RETENTION_DAYS ago, every night at 03:35 UTC, on one
 * instance; a delivery still pending (waiting for a retry) is never
 * touched. The store prunes (webhooks.store.ts: the deliveries, their
 * attempt logs, the messages left without one) but never on its own; this
 * job then deletes the recorded requests (webhook.transport.ts) whose
 * delivery is gone, across tenants (`Tenancy.acrossTenants`): one rule for
 * every tenant. Both in batches: no statement grows with the tables.
 */
@Injectable()
export class WebhookDeliveryRetentionJob {
  private readonly logger = new Logger('Webhooks');

  constructor(
    @Inject(webhooksConfig.KEY)
    private readonly config: ConfigType<typeof webhooksConfig>,
    private readonly store: PostgresWebhookStore,
    private readonly repository: WebhooksRepository,
    private readonly tenancy: Tenancy,
  ) {}

  /** Returns how many deliveries and recorded requests were deleted. */
  @Cron('35 3 * * *', { name: 'webhook-delivery-retention', timeZone: 'UTC' })
  @OnOneInstance({ key: 'webhooks:delivery-retention' })
  @WithoutOverlapping()
  async run(now = new Date()) {
    const days = this.config.retentionDays;
    const before = now.getTime() - days * 86_400_000;
    const deliveries = await this.store.pruneDeliveries(before);
    // After the deliveries: a request row outlives its own by a night at most.
    // A nightly job has no ambient transaction: each batch commits on its own.
    const requests = await this.tenancy.acrossTenants(
      'webhook-delivery-retention',
      () =>
        deleteInBatches((limit) =>
          this.repository.deleteOrphanRequests(before, limit),
        ),
    );
    this.logger.log(
      `Old webhook deliveries deleted: ${deliveries} deliveries, ${requests} recorded requests (${days} days).`,
    );
    return { deliveries, requests };
  }
}
