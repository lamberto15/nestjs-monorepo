import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../../iam/access/access.module.js';
import { WebhookCatalog } from '../webhooks/webhook-catalog.js';
import { WebhooksModule } from '../webhooks/webhooks.module.js';
import { FeedController } from './feed.controller.js';
import { feedConfig } from './feed.config.js';
import { feedRelay } from './feed.relay.js';
import { FeedRepository } from './feed.repository.js';
import { FeedRetentionJob } from './feed-retention.job.js';
import { FeedService } from './feed.service.js';

/** Its outbox consumer's token: a value made at start (feed.relay.ts). */
const FEED_RELAY = Symbol('FeedRelay');

/**
 * The event feed (README.md): every event of the webhooks catalog
 * (`WebhooksModule.forFeature()`/`forRecord()`), numbered per tenant in
 * the order it is written, read after a cursor at `GET /v1/feed`. Nothing
 * depends on it.
 */
@Module({
  imports: [ConfigModule.forFeature(feedConfig), AccessModule, WebhooksModule],
  controllers: [FeedController],
  providers: [
    FeedService,
    FeedRepository,
    FeedRetentionJob,
    {
      provide: FEED_RELAY,
      inject: [WebhookCatalog, FeedService],
      useFactory: feedRelay,
    },
  ],
  exports: [FeedService],
})
export class FeedModule {}
