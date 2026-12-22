import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { I18nService } from '@nestjs/i18n';
import { Locks } from '@nestjs/locks';
import { minutes } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { JobIndex } from '../../core/jobs/job-index.js';
import {
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';

/** How many exports, imports or account exports one person may start: each is a job for the workers. */
export const STARTS = { limit: 10, ttl: minutes(1) };

/**
 * How many of a person's exports and imports may wait or run at once in a
 * tenant, and how many of their account exports: the workers run one or two
 * at a time, for everyone.
 */
export const MAX_OPEN_TRANSFERS = 5;

/** Both limits' 429, as a route that starts one documents it. */
export const tooMany = (what: string) =>
  `More than ${STARTS.limit} a minute from one user (rate_limited), or ${MAX_OPEN_TRANSFERS} of your ${what} wait or run already (too_many_transfers).`;

/** Keeps a person to MAX_OPEN_TRANSFERS jobs waiting or running in a queue. */
@Injectable()
export class OpenTransfers {
  constructor(
    private readonly jobs: JobIndex,
    private readonly locks: Locks,
    private readonly i18n: I18nService,
  ) {}

  /**
   * Runs `start`, which queues one more and lists it in the JobIndex list it
   * is given, where they are counted: a 429 `too_many_transfers` while
   * MAX_OPEN_TRANSFERS of the person's wait or run. One start at a time for
   * each person: two at once can't both take the last place.
   */
  start<T>(
    queue: Pick<Queue, 'name' | 'getJobState'>,
    tenantId: string | null,
    principal: RequestPrincipal,
    start: (list: string) => Promise<T>,
  ) {
    const list = `${queue.name}:open`;
    return this.locks.withLock(
      `${queue.name}:${tenantId}:${principalKey(principal)}`,
      async () => {
        // One that ended leaves the list here, at the next count.
        const open = await this.jobs.page(
          list,
          tenantId,
          principal,
          { limit: MAX_OPEN_TRANSFERS },
          async (id) =>
            ['completed', 'failed', 'unknown'].includes(
              await queue.getJobState(id),
            )
              ? null
              : { id },
        );
        if (open.items.length >= MAX_OPEN_TRANSFERS) {
          throw new HttpException(
            {
              code: 'too_many_transfers',
              message: this.i18n.translate('dataTransfer.tooMany', {
                args: { max: MAX_OPEN_TRANSFERS },
              }),
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        return start(list);
      },
      { wait: '10s' },
    );
  }
}
