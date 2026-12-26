import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TransactionHost } from '@nestjs-cls/transactional';
import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { StorageDisk } from '@nestjs/storage';
import type { Job } from 'bullmq';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { isCancelled } from '../../core/jobs/job-cancel.js';
import { reportError } from '../../core/observability/report-error.js';
import { Events } from '../../core/outbox/events.js';
import { inTenantOf, TenantWorkerHost } from '../../core/tenancy/tenant-job.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { Realtime } from '../realtime/realtime.service.js';
import type { RecordRegistration } from '../records/records.service.js';
import { isTenantFileKey } from '../storage/storage.keys.js';
import {
  dataExportReady,
  dataFailed,
  dataImportFinished,
  dataProgress,
  transferFinished,
  type TransferFinished,
} from './data-transfer.events.js';
import {
  CANCELLED,
  createdOrUpdated,
  DATA_TRANSFERS,
  failureOf,
  publicReason,
  ROW_NUMBERS,
  shownReason,
  TransferCancelled,
  TransferRefused,
  transferKey,
} from './data-transfer.service.js';
import type {
  ImportProgress,
  ImportRowError,
  TransferColumn,
  TransferFormat,
  TransferJob,
  TransferResult,
} from './data-transfer.types.js';
import {
  CONTENT_TYPES,
  createWriter,
  FormatError,
  readRecords,
} from './formats.js';
import { ListExporters } from './list-exporters.js';
import { MappingError } from './import-mapping.js';
import { importRules, type ImportRules, ImportRows } from './import-rows.js';
import { PrincipalNow } from './principal-now.js';
import {
  TENANT_EXPORT,
  TENANT_EXPORT_COLUMNS,
  TenantExport,
} from './tenant-export.js';
import { TRANSFER_LINK_TTL_MS } from './transfer-retention.js';
import {
  ImportBroke,
  type ImportGroup,
  RecordTransfers,
} from './record-transfers.js';

type ExportJob = Extract<TransferJob, { kind: 'export' }>;
type ImportJob = Extract<TransferJob, { kind: 'import' }>;

/** An import under way: how far it got, and what it refused. */
interface ImportRun {
  readonly job: Job<ImportJob>;
  readonly token: string;
  readonly principal: RequestPrincipal;
  readonly registration: RecordRegistration;
  /** Rows read. */
  rows: number;
  imported: number;
  childrenImported: number;
  /** The row up to which every row is saved or refused. */
  savedTo: number;
  errors: ImportRowError[];
  /** Why it ended before the end of the file (a limit, or it broke). */
  stopped?: ImportRowError;
  /** Its worker was taken for lost: it was told as failed already. */
  lost: boolean;
}

/** An import reports its progress every this many rows. */
const PROGRESS_EVERY = 500;
/** An export tells its progress at most this often (ms). */
const PROGRESS_INTERVAL = 1000;
/** Rows written in one transaction. */
const GROUP = 200;
/** Errors kept in an import's report: past it, the import is stopped as unusable. */
const MAX_ERRORS = 10_000;

/** What people may read of an error is marked; the rest stays in the logs. */
const marked = (error: unknown) =>
  error instanceof TransferRefused ||
  error instanceof FormatError ||
  error instanceof MappingError
    ? new Error(shownReason(error.message))
    : error;

/** How many rows these errors refuse, of those up to `upTo`. */
const refusedRows = (errors: readonly ImportRowError[], upTo = Infinity) =>
  new Set(errors.flatMap(({ row }) => (row <= upTo ? [row] : []))).size;

/** A file's bytes, refused past a size (its upload was refused past it already). */
const atMost = (maxBytes: number) => {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) {
        callback(
          new TransferRefused(
            `The file is larger than the ${maxBytes} byte limit.`,
          ),
        );
      } else {
        callback(null, chunk);
      }
    },
  });
};

/**
 * Runs exports and imports on the workers, in the tenant the job was
 * started in (TenantWorkerHost). The principal is looked up again first: a
 * user deactivated meanwhile, or no longer a member, gets nothing. When a
 * transfer ends, `transferFinished` is published (a scheduled report mails
 * its file): on completion here, on a failure for good in `onFailed`,
 * which also hears a job BullMQ fails itself (its worker died mid-run).
 */
// A transfer whose worker was lost (a redeploy mid-way) is run again, once
// (BullMQ's default): an export writes its file anew. An import that had
// saved rows is refused then (`import()`), so it creates none twice.
@Processor(DATA_TRANSFERS, { concurrency: 2 })
export class DataTransferProcessor extends TenantWorkerHost<
  TransferJob,
  TransferResult
> {
  private readonly logger = new Logger('DataTransfer');

  constructor(
    private readonly transfers: RecordTransfers,
    private readonly exporters: ListExporters,
    private readonly tenantExport: TenantExport,
    private readonly principals: PrincipalNow,
    private readonly audit: AuditService,
    private readonly events: Events,
    private readonly disk: StorageDisk,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly realtime: Realtime,
  ) {
    super();
  }

  async handle(job: Job<TransferJob>, token?: string): Promise<TransferResult> {
    let result: TransferResult;
    try {
      const { principal: starter, tenantId } = job.data;
      const principal =
        tenantId && starter.tenantId === tenantId
          ? await this.principals.of(
              starter.kind,
              starter.id,
              tenantId,
              starter.kind === 'user' ? starter.impersonator : undefined,
            )
          : null;
      if (!principal) {
        throw new TransferRefused(
          'The account that started this transfer is no longer active.',
        );
      }
      result =
        job.data.kind === 'export'
          ? await this.export(job as Job<ExportJob>, principal)
          : await this.import(job as Job<ImportJob>, principal, token!);
    } catch (error) {
      throw marked(error);
    }
    await this.finished({
      id: job.id!,
      job: job.data,
      status: 'completed',
      result,
    });
    return result;
  }

  /** Failed for good (one attempt), cancelled, or failed by BullMQ, its worker lost twice: the event says so. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<TransferJob> | undefined, error: Error) {
    if (!job) return;
    const cancelled = error.message === CANCELLED;
    if (!cancelled) {
      this.logger.warn('A transfer failed', {
        id: job.id,
        error: error.message,
      });
    }
    await inTenantOf(job.data, async () => {
      // After the queue marked it failed, so a refetch says `failed`; before
      // the event, whose database may be what failed.
      this.realtime.toPrincipal(job.data.principal, dataFailed, {
        id: job.id!,
        name: job.data.name,
        kind: job.data.kind,
        error: failureOf(job, error.message),
      });
      await this.finished({
        id: job.id!,
        job: job.data,
        status: cancelled ? 'cancelled' : 'failed',
        error: error.message,
      });
    }).catch((failure: unknown) =>
      this.logger.error('A failed transfer could not be announced', {
        id: job.id,
        error: String(failure),
      }),
    );
  }

  /** Ends a transfer its person cancelled since the last batch. */
  private async endIfCancelled(job: Job<TransferJob>) {
    if (await isCancelled(this.worker, job.id!)) throw new TransferCancelled();
  }

  private finished(event: TransferFinished) {
    return this.txHost.withTransaction(() =>
      this.events.publish(transferFinished, event, { key: event.id }),
    );
  }

  private async export(
    job: Job<ExportJob>,
    principal: RequestPrincipal,
  ): Promise<TransferResult> {
    const { name, format, filters, sort, timezone } = job.data;
    let columns: readonly TransferColumn[];
    let pages: AsyncIterable<Record<string, unknown>[]>;
    const exporter = this.exporters.find(name);
    if (name === TENANT_EXPORT) {
      // The operators' export of a whole tenant: checked again, the operator may have lost the right since.
      const tenantId = filters.tenantId;
      if (!tenantId || !(await this.tenantExport.allowed(principal))) {
        throw new TransferRefused('Nothing to export named "tenant".');
      }
      columns = TENANT_EXPORT_COLUMNS;
      pages = this.tenantExport.batches(tenantId);
    } else if (exporter) {
      // As a record's, below: the right to it and its filters may have changed since.
      if (!(await this.exporters.mayExport(principal, exporter))) {
        throw new TransferRefused(`Nothing to export named "${name}".`);
      }
      ({ columns } = exporter);
      pages = exporter.pages(
        principal,
        this.exporters.parse(exporter, filters, sort),
      );
    } else {
      const registration = this.transfers.find(name);
      if (!registration)
        throw new TransferRefused(`Nothing to export named "${name}".`);
      // Parsed again here: the job is JSON, and the permissions may have changed since.
      const listed = await this.transfers.query(
        principal,
        registration,
        filters,
        sort,
      );
      const includeChildren = job.data.includeChildren ?? true;
      columns = await this.transfers.exportColumns(registration, principal, {
        includeChildren,
      });
      pages = this.transfers.pages(principal, registration, listed, {
        includeChildren,
      });
    }
    const key = transferKey(job.data.tenantId!, `${job.id}.${format}`);
    let rows = 0;
    let toldAt = 0;
    await this.writeFile(
      key,
      format,
      columns,
      async (write) => {
        await this.endIfCancelled(job);
        for await (const batch of pages) {
          await write(batch);
          rows += batch.length;
          await job.updateProgress({ processed: rows });
          await this.endIfCancelled(job);
          if (Date.now() - toldAt >= PROGRESS_INTERVAL) {
            toldAt = Date.now();
            this.realtime.toPrincipal(principal, dataProgress, {
              id: job.id!,
              name,
              kind: 'export',
              processed: rows,
            });
          }
        }
      },
      timezone,
    );
    this.realtime.toPrincipal(principal, dataExportReady, {
      id: job.id!,
      name,
      rows,
      url: await this.disk.signedUrl(key, { expiresIn: TRANSFER_LINK_TTL_MS }),
    });
    await this.audit.record(principal, {
      action: 'data.exported',
      targetType: 'data-transfer',
      targetId: job.id,
      details: { name, format, rows },
    });
    return { kind: 'export', key, rows };
  }

  private async import(
    job: Job<ImportJob>,
    principal: RequestPrincipal,
    token: string,
  ): Promise<TransferResult> {
    const { name, key, dryRun, matchOn, childDelimiter } = job.data;
    // A payload naming another key (another tenant's file) is refused, neither read nor deleted.
    if (!isTenantFileKey(job.data.tenantId!, key)) {
      throw new TransferRefused(
        'The upload is not one of this tenant’s files.',
      );
    }
    const registration = this.transfers.find(name);
    if (
      !registration ||
      !(await this.transfers.mayImport(principal, registration, matchOn))
    ) {
      await this.disk.delete(key).catch(() => undefined);
      throw new TransferRefused(`Nothing to import named "${name}".`);
    }
    const rules = await importRules(
      this.transfers,
      principal,
      registration,
      dryRun,
    );
    const run: ImportRun = {
      job,
      token,
      principal,
      registration,
      rows: 0,
      imported: 0,
      childrenImported: 0,
      savedTo: 0,
      errors: [],
      lost: false,
    };
    const pending: ImportGroup[] = [];
    const rows = new ImportRows(
      rules,
      { matchOn, childDelimiter },
      async (group) => {
        pending.push(group);
        if (pending.length >= GROUP) await this.save(run, pending.splice(0));
      },
      (errors) => run.errors.push(...errors),
    );
    try {
      const before = job.progress as Partial<ImportProgress>;
      if (!dryRun && (before.imported || before.savingTo)) {
        throw new TransferRefused(
          'This import was interrupted: it is not run again from the start.',
        );
      }
      await this.endIfCancelled(job);
      await this.read(run, rules, rows);
      await rows.end();
      await this.save(run, pending);
    } catch (error) {
      this.stopPartWay(run, error);
    } finally {
      // The upload was only a means: it goes, whatever happened, unless
      // another worker took the job over and reads it. Not known (Redis is
      // away): the nightly sweep takes it.
      if (await this.holds(run).catch(() => false)) {
        await this.disk.delete(key).catch(() => undefined);
      }
    }
    return this.finishImport(run, rows.usesChildren);
  }

  /** Reads the file into `rows`, to its end or to a limit (`stopped`), telling the progress. */
  private async read(run: ImportRun, rules: ImportRules, rows: ImportRows) {
    const { name, format, key, mapping, limits } = run.job.data;
    const { body } = await this.disk.get(key);
    const sized = atMost(limits.maxBytes);
    pipeline(body, sized).catch(() => undefined);
    for await (const { row, record } of readRecords(format, sized, {
      dateColumns: rules.dateColumns,
      mapping,
      repeatablePrefixes: new Set(rules.children.keys()),
    })) {
      if (row === 1) rows.start(record);
      const limit =
        row > limits.maxRows
          ? `${limits.maxRows} row limit`
          : run.errors.length > MAX_ERRORS
            ? `${MAX_ERRORS} error limit`
            : undefined;
      if (limit) {
        rows.cut(record, limit);
        run.stopped = {
          row,
          path: '',
          message: `The file has more than the ${limit}: this row and the ones after it were not read. ${ROW_NUMBERS}`,
        };
        return;
      }
      run.rows = row;
      await rows.add(row, record);
      if (row % PROGRESS_EVERY === 0) {
        await this.progress(run).catch(() => undefined);
        this.realtime.toPrincipal(run.principal, dataProgress, {
          id: run.job.id!,
          name,
          kind: 'import',
          processed: run.rows,
          imported: run.imported,
          failed: run.errors.length,
        });
      }
    }
  }

  /** Writes these records (a dry run checks them), counting what each transaction saved. */
  private async save(run: ImportRun, groups: readonly ImportGroup[]) {
    if (!groups.length) return;
    const { job, principal, registration } = run;
    await this.endIfCancelled(job);
    const { dryRun, matchOn, childMode = 'merge' } = job.data;
    for await (const saved of dryRun
      ? [
          this.transfers.check(principal, registration, groups, {
            matchOn,
            childMode,
          }),
        ]
      : this.transfers.write(principal, registration, groups, {
          matchOn,
          childMode,
          committing: async (to) => {
            // Taken for lost, it was already told as failed: it saves no more.
            run.lost = !(await this.holds(run));
            if (run.lost) throw new Error('The import lost its lock.');
            await this.progress(run, to);
          },
        })) {
      run.imported += saved.written;
      run.childrenImported += saved.childrenWritten;
      run.savedTo = saved.to;
      run.errors.push(...saved.errors);
      // Never what ends an import: its next commit needs Redis to answer anyway.
      await this.progress(run).catch(() => undefined);
    }
  }

  /** Whether the job is still this worker's: its lock, kept for another while. */
  private holds({ job, token }: ImportRun) {
    return job.extendLock(token, this.worker.opts.lockDuration!);
  }

  private progress(run: ImportRun, savingTo?: number) {
    return run.job.updateProgress({
      processed: run.rows,
      imported: run.imported,
      failed: run.errors.length,
      savedTo: run.savedTo,
      refused: refusedRows(run.errors, run.savedTo),
      savingTo,
    } satisfies ImportProgress);
  }

  /**
   * An import that broke, or was cancelled. With records saved it is not a
   * failure: they stay, so it finishes, and its result says what went in and
   * where to go on, rather than a bare failure inviting a re-import. Else, or
   * when what is saved is not known, it throws what broke it.
   */
  private stopPartWay(run: ImportRun, error: unknown) {
    const { row, cause, inDoubt } =
      error instanceof ImportBroke ? error : new ImportBroke(run.rows, error);
    if (run.job.data.dryRun || !run.imported || inDoubt || run.lost) {
      throw cause;
    }
    const { savedTo } = run;
    run.rows = savedTo;
    run.errors = run.errors.filter((refused) => refused.row <= savedTo);
    run.stopped = {
      row: savedTo + 1,
      path: '',
      message: `${publicReason((marked(cause) as Error).message)} It got as far as row ${row}: the rows from row ${savedTo + 1} on are left to import. ${ROW_NUMBERS}`,
    };
    if (cause instanceof TransferCancelled) return;
    this.logger.warn('An import stopped part-way', {
      id: run.job.id,
      row,
      error: String(cause),
    });
    reportError(cause);
  }

  /** The end of an import: its errors in a file, its audit entry, and the person told. */
  private async finishImport(
    run: ImportRun,
    usesChildren: boolean,
  ): Promise<TransferResult> {
    const { job, principal, rows, imported, errors, stopped } = run;
    const { name, format, dryRun, matchOn } = job.data;
    if (stopped) errors.push(stopped);
    let errorsKey: string | undefined;
    if (errors.length) {
      errorsKey = transferKey(job.data.tenantId!, `${job.id}-errors.csv`);
      await this.writeFile(
        errorsKey,
        'csv',
        [{ key: 'row' }, { key: 'path', header: 'field' }, { key: 'message' }],
        (write) => write(errors as unknown as Record<string, unknown>[]),
      );
    }
    const failed = refusedRows(errors);
    const ended = stopped && {
      stopped: { row: stopped.row, message: stopped.message },
    };
    await this.audit.record(principal, {
      action: dryRun ? 'data.import-checked' : 'data.imported',
      targetType: 'data-transfer',
      targetId: job.id,
      details: {
        name,
        format,
        rows,
        imported,
        failed,
        action: matchOn ? 'update' : 'create',
      },
    });
    this.realtime.toPrincipal(principal, dataImportFinished, {
      id: job.id!,
      name,
      rows,
      imported,
      ...createdOrUpdated(imported, matchOn),
      failed,
      ...ended,
    });
    return {
      kind: 'import',
      rows,
      imported,
      ...(usesChildren && { childrenImported: run.childrenImported }),
      failed,
      dryRun,
      errorsKey,
      ...ended,
    };
  }

  /**
   * Streams a file onto the disk while `produce` writes its rows. A failure
   * on either side fails the whole, and the stream is destroyed, so an
   * upload in progress is aborted rather than left open.
   */
  private async writeFile(
    key: string,
    format: TransferFormat,
    columns: readonly TransferColumn[],
    produce: (
      write: (rows: Record<string, unknown>[]) => Promise<void>,
    ) => Promise<void>,
    timeZone?: string,
  ) {
    const writer = createWriter(format, columns, timeZone);
    const stored = this.disk.put(key, writer.output, {
      contentType: CONTENT_TYPES[format],
    });
    try {
      await Promise.all([
        (async () => {
          await produce(writer.write);
          await writer.end();
        })(),
        stored,
      ]);
    } catch (error) {
      writer.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
}
