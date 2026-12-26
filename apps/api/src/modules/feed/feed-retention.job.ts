import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';
import { deleteInBatches } from '../../core/database/batches.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { feedConfig } from './feed.config.js';
import { FeedRepository } from './feed.repository.js';

const JOB = 'feed-retention';

/**
 * Deletes the events published more than FEED_RETENTION_DAYS ago, every
 * night at 04:50 UTC, on one instance, tenant by tenant. Only a prefix of
 * positions goes (up to the last old one), so the feed keeps no hole a
 * reader could take for an event yet to come: a cursor before what is left
 * is told so (410).
 */
@Injectable()
export class FeedRetentionJob {
  private readonly logger = new Logger('Feed');

  constructor(
    private readonly repository: FeedRepository,
    private readonly tenancy: Tenancy,
    @Inject(feedConfig.KEY)
    private readonly config: ConfigType<typeof feedConfig>,
  ) {}

  /** Returns how many events were deleted. */
  @Cron('50 4 * * *', { name: JOB, timeZone: 'UTC' })
  @OnOneInstance({ key: 'feed:retention' })
  @WithoutOverlapping()
  async run(now = new Date()) {
    const days = this.config.retentionDays;
    const before = new Date(now.getTime() - days * 86_400_000);
    const counts = await this.tenancy.forEachTenant(
      JOB,
      async () => {
        const through = await this.repository.lastPositionBefore(before);
        return through === undefined
          ? 0
          : deleteInBatches((limit) =>
              this.repository.deleteThrough(through, limit),
            );
      },
      { includeInactive: true },
    );
    const deleted = [...counts.values()].reduce((sum, n) => sum + n, 0);
    this.logger.log('Old feed events deleted', { deleted, days });
    return deleted;
  }
}
