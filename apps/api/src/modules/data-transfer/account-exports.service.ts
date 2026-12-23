import { randomUUID } from 'node:crypto';
import { InjectQueue, OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { StorageDisk } from '@nestjs/storage';
import type { Job, Queue } from 'bullmq';
import {
  type Cancellable,
  cancelJob,
  isCancelled,
} from '../../core/jobs/job-cancel.js';
import { JobIndex } from '../../core/jobs/job-index.js';
import { jobStatusOf } from '../../core/jobs/job-status.js';
import {
  type TenantEnvelope,
  TenantWorkerHost,
} from '../../core/tenancy/tenant-job.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { PersonalDataService } from '../../iam/personal-data/personal-data.service.js';
import { accountFileKey } from '../storage/storage.keys.js';
import type { TransferFormat } from './data-transfer.types.js';
import { CONTENT_TYPES, createWriter } from './formats.js';
import { OpenTransfers } from './open-transfers.js';
import {
  keptUntil,
  linkWhileKept,
  TRANSFER_KEPT_MS,
} from './transfer-retention.js';

/** The queue of the people's own data exports. */
export const ACCOUNT_EXPORTS = 'account-exports';

/** Where a person's export is written (`accounts/<id>/exports/…`). */
const exportsOf = (userId: string) => accountFileKey(userId, 'exports/');

type ExportJob = TenantEnvelope &
  Cancellable & { userId: string; format: TransferFormat };
/** The deletion of a finished export's file once it is no longer kept. */
type ExpiryJob = TenantEnvelope & { key: string };

/** The name and id of an export's expiry job: one per export, however often it runs. */
const EXPIRY = 'expire';
export const expiryOf = (exportId: string) => `${exportId}-expiry`;

/** Why the job of a cancelled export ended, which tells it from one that failed. */
const CANCELLED = 'The export was cancelled.';

interface ExportResult {
  key: string;
  rows: number;
}

/** One row of the file: the section it comes from, the tenant (empty: the account's own), and the record as JSON. */
const COLUMNS = [
  { key: 'kind' },
  { key: 'tenantId' },
  { key: 'id' },
  { key: 'data' },
];

/**
 * A copy of everything held about a person (`POST /v1/account/export`), as a
 * file: a background job in no tenant that walks every module's
 * `@PersonalData()` section (PersonalDataService) and writes one row per
 * record. Listed and read by its person alone.
 */
@Injectable()
export class AccountExports {
  constructor(
    @InjectQueue(ACCOUNT_EXPORTS)
    private readonly queue: Queue<ExportJob, ExportResult>,
    private readonly jobs: JobIndex,
    private readonly open: OpenTransfers,
    private readonly disk: StorageDisk,
    private readonly audit: AuditService,
    private readonly tenancy: Tenancy,
  ) {}

  /** Queues one more, of the few a person may have open (OpenTransfers). */
  start(user: UserPrincipal, format: TransferFormat) {
    return this.open.start(this.queue, null, user, (list) =>
      this.enqueue(user, format, list),
    );
  }

  private async enqueue(
    user: UserPrincipal,
    format: TransferFormat,
    openList: string,
  ) {
    const id = randomUUID();
    // Listed before it is queued: an entry whose job never came is skipped.
    await this.jobs.add([ACCOUNT_EXPORTS, openList], null, user, id);
    await this.queue.add(
      'export',
      { tenantId: null, userId: user.id, format },
      {
        jobId: id,
        attempts: 1,
        removeOnComplete: { age: TRANSFER_KEPT_MS / 1000 },
        removeOnFail: { age: TRANSFER_KEPT_MS / 1000 },
      },
    );
    // The person's own entry: in no tenant's log, as the old export wrote it.
    await this.tenancy.run(null, () =>
      this.audit.record(user, {
        action: 'data.export-started',
        targetType: 'data-transfer',
        targetId: id,
        details: { name: 'account', format },
      }),
    );
    return { id, status: 'queued' as const };
  }

  async list(user: UserPrincipal, query: { limit: number; cursor?: string }) {
    return this.jobs.page(ACCOUNT_EXPORTS, null, user, query, async (id) => {
      const job = await this.queue.getJob(id);
      return job && job.data.userId === user.id ? this.view(job) : null;
    });
  }

  async status(user: UserPrincipal, id: string) {
    return this.view(await this.own(user, id));
  }

  /** Cancels one that waits (it never runs) or runs (its worker ends it at the next batch, with no file). */
  async cancel(user: UserPrincipal, id: string) {
    const job = await this.own(user, id);
    if (await cancelJob(job)) {
      await this.tenancy.run(null, () =>
        this.audit.record(user, {
          action: 'data.export-cancelled',
          targetType: 'data-transfer',
          targetId: id,
          details: { name: 'account' },
        }),
      );
    }
    return this.view(job);
  }

  private async own(user: UserPrincipal, id: string) {
    const job = await this.queue.getJob(id);
    if (!job || job.data.userId !== user.id) {
      throw new NotFoundException(`Export ${id} not found.`);
    }
    return job;
  }

  private async view(read: Job<ExportJob, ExportResult>) {
    let job = read;
    const state = await job.getState();
    if (
      (state === 'completed' && job.returnvalue == null) ||
      (state === 'failed' && job.failedReason == null)
    ) {
      job = (await this.queue.getJob(read.id!)) ?? job;
    }
    const finishedAt =
      (state === 'completed' || state === 'failed') && job.finishedOn
        ? job.finishedOn
        : null;
    // The person's own file: no right to check again, only its retention.
    const url =
      state === 'completed' && finishedAt
        ? await linkWhileKept(this.disk, job.returnvalue.key, finishedAt)
        : undefined;
    const status = jobStatusOf(state, {
      asked: job.data.cancelled,
      ended: job.failedReason === CANCELLED,
    });
    return {
      id: job.id!,
      kind: 'export' as const,
      name: 'account' as const,
      format: job.data.format,
      status,
      progress:
        typeof job.progress === 'object'
          ? (job.progress as Record<string, number>)
          : {},
      createdAt: new Date(job.timestamp).toISOString(),
      finishedAt: finishedAt && new Date(finishedAt).toISOString(),
      expiresAt: finishedAt && new Date(keptUntil(finishedAt)).toISOString(),
      ...(status === 'failed' && { error: 'The export failed: ask again.' }),
      ...(state === 'completed' && {
        result: { rows: job.returnvalue.rows, ...(url && { url }) },
      }),
    };
  }
}

/**
 * Writes the file on a worker, for a person who is still active, and queues
 * its deletion for when it is no longer kept: nothing else names the file
 * once the export's job is pruned.
 */
@Processor(ACCOUNT_EXPORTS)
export class AccountExportProcessor extends TenantWorkerHost<
  ExportJob | ExpiryJob,
  ExportResult | void
> {
  private readonly logger = new Logger('AccountExport');

  constructor(
    @InjectQueue(ACCOUNT_EXPORTS)
    private readonly queue: Queue<ExpiryJob>,
    private readonly personalData: PersonalDataService,
    private readonly users: UsersRepository,
    private readonly disk: StorageDisk,
  ) {
    super();
  }

  async handle(job: Job<ExportJob | ExpiryJob>) {
    if ('key' in job.data) {
      // Run late if no worker was up at the deadline; a missing file is no error.
      await this.disk.delete(job.data.key);
      return;
    }
    return this.export(job as Job<ExportJob>);
  }

  private async export(job: Job<ExportJob>): Promise<ExportResult> {
    const { userId, format } = job.data;
    if (!(await this.users.findActive(userId))) {
      throw new Error('The account is no longer active.');
    }
    await this.endIfCancelled(job);
    const key = `${exportsOf(userId)}${job.id}.${format}`;
    const writer = createWriter(format, COLUMNS);
    const stored = this.disk.put(key, writer.output, {
      contentType: CONTENT_TYPES[format],
    });
    let rows = 0;
    try {
      await Promise.all([
        (async () => {
          await this.personalData.export(userId, async (batch) => {
            await writer.write(
              batch.rows.map((row) => ({
                kind: batch.section,
                tenantId: batch.tenantId,
                id: typeof row.id === 'string' ? row.id : null,
                data: row,
              })),
            );
            rows += batch.rows.length;
            await job.updateProgress({ processed: rows });
            await this.endIfCancelled(job);
          });
          await writer.end();
        })(),
        stored,
      ]);
    } catch (error) {
      writer.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    // Due when the export stops being kept (keptUntil): it ends right after
    // this. A run again (stalled) keeps the first one, by its id.
    await this.queue
      .add(
        EXPIRY,
        { tenantId: null, key },
        {
          jobId: expiryOf(job.id!),
          delay: TRANSFER_KEPT_MS,
          removeOnComplete: true,
        },
      )
      .catch(async (error: unknown) => {
        // Not queued, the file would outlive its retention: the export fails instead.
        await this.disk.delete(key);
        throw error;
      });
    return { key, rows };
  }

  private async endIfCancelled(job: Job<ExportJob>) {
    if (await isCancelled(this.worker, job.id!)) throw new Error(CANCELLED);
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<ExportJob | ExpiryJob> | undefined, error: Error) {
    if (error.message === CANCELLED) return;
    this.logger.warn('An account export job failed', {
      id: job?.id,
      name: job?.name,
      error: error.message,
    });
  }
}
