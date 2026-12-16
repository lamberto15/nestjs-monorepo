import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OnOneInstance, WithoutOverlapping } from '@nestjs/locks';
import { Cron } from '@nestjs/schedule';
import { deleteInBatches } from '../../core/database/batches.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { aiConfig } from './ai.config.js';
import { AiRepository } from './ai.repository.js';
import { AiThreadsRepository } from './ai-threads.repository.js';

const JOB = 'ai-run-retention';

/**
 * Deletes ended runs older than AI_RUN_RETENTION_DAYS and inactive assistant
 * chat threads older than AI_THREAD_RETENTION_DAYS every night at 04:50 UTC,
 * on one instance, across tenants (`Tenancy.acrossTenants`). Queued or running
 * runs stay until their worker finishes.
 */
@Injectable()
export class AiRunRetentionJob {
  private readonly logger = new Logger('Ai');

  constructor(
    private readonly repository: AiRepository,
    private readonly threads: AiThreadsRepository,
    private readonly tenancy: Tenancy,
    @Inject(aiConfig.KEY)
    private readonly config: ConfigType<typeof aiConfig>,
  ) {}

  /** Returns how many runs and threads were deleted. */
  @Cron('50 4 * * *', { name: JOB, timeZone: 'UTC' })
  @OnOneInstance({ key: 'ai:run-retention' })
  @WithoutOverlapping()
  async run(now = new Date()) {
    const runDays = this.config.runRetentionDays;
    const threadDays = this.config.threadRetentionDays;
    const runsBefore = new Date(now.getTime() - runDays * 86_400_000);
    const threadsBefore = new Date(now.getTime() - threadDays * 86_400_000);
    const deletedRuns = await this.tenancy.acrossTenants(JOB, () =>
      deleteInBatches((limit) =>
        this.repository.deleteEnded(runsBefore, limit),
      ),
    );
    const deletedThreads = await this.tenancy.acrossTenants(JOB, () =>
      deleteInBatches((limit) =>
        this.threads.deleteInactive(threadsBefore, limit),
      ),
    );
    this.logger.log('Old AI data deleted', {
      deletedRuns,
      runDays,
      deletedThreads,
      threadDays,
    });
    return deletedRuns + deletedThreads;
  }
}
