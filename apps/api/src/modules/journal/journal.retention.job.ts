import { TransactionHost } from '@nestjs-cls/transactional';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';
import { DELETE_BATCH } from '../../core/database/batches.js';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { monthStart } from '../../core/database/months.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { journalConfig } from './journal.config.js';
import { JournalRepository } from './journal.repository.js';

const JOB = 'journal-retention';

/**
 * Deletes journal entries older than JOURNAL_KEEP_MONTHS (unset: none),
 * every night at 03:05 UTC, on one instance. A month goes at once, every
 * tenant's together, but for what legal holds keep. One with more of that than
 * fits in memory goes row by row, each tenant's in its scope; so do entries of
 * a month that has no table of its own.
 */
@Injectable()
export class JournalRetentionJob {
  private readonly logger = new Logger(JournalRetentionJob.name);

  constructor(
    private readonly repository: JournalRepository,
    private readonly tenancy: Tenancy,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    @Inject(journalConfig.KEY)
    private readonly config: ConfigType<typeof journalConfig>,
  ) {}

  @Cron('5 3 * * *', { name: JOB, timeZone: 'UTC' })
  @OnOneInstance({ key: 'journal:retention' })
  @WithoutOverlapping()
  async run(now = new Date()) {
    const { keepMonths } = this.config;
    if (!keepMonths) return;
    const before = monthStart(now, -keepMonths);
    const emptied = await this.tenancy.acrossTenants(JOB, async () => {
      const gone: string[] = [];
      for (const month of await this.repository.monthsBefore(before)) {
        const done = await this.txHost.withTransaction(() =>
          this.repository.emptyMonth(month),
        );
        if (done) gone.push(month.name);
      }
      return gone;
    });
    await this.tenancy.forEachTenant(
      JOB,
      async () => {
        let after:
          Awaited<ReturnType<JournalRepository['deleteBefore']>> | undefined;
        do {
          after = await this.repository.deleteBefore(
            before,
            DELETE_BATCH,
            after,
          );
        } while (after);
      },
      { includeInactive: true },
    );
    this.logger.log('Old journal entries deleted', { before, emptied });
  }
}
