import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { queuesConfig, runsWorkers } from '../../core/queues/queues.config.js';
import { WebhooksRepository } from './webhooks.repository.js';

/**
 * `webhook_delivery_lag_seconds` (core/metrics): how long the most overdue
 * outgoing webhook delivery never yet tried has waited (0 when none is): how
 * far the sending is behind. Retries are out, or one endpoint that never
 * answers would keep it high for good. Not `WebhookDeliveries.stats()`, whose
 * lag counts them. Shared state
 * (PostgreSQL): every worker reports the same value, aggregate with max().
 * Only worker processes report it.
 */
@Injectable()
export class WebhookMetrics implements OnModuleInit {
  constructor(
    private readonly repository: WebhooksRepository,
    private readonly metrics: MetricsService,
    @Inject(queuesConfig.KEY)
    private readonly queues: ConfigType<typeof queuesConfig>,
  ) {}

  onModuleInit() {
    if (!runsWorkers(this.queues.role)) {
      return;
    }
    this.metrics.collect(
      'webhook_delivery_lag_seconds',
      'How long the most overdue webhook delivery not yet tried has waited.',
      async () => {
        const now = Date.now();
        const due = await this.repository.oldestUntriedDueAt(now);
        return [{ value: due === null ? 0 : (now - due) / 1000 }];
      },
      's',
    );
  }
}
