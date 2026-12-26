import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { I18nService } from '@nestjs/i18n';
import { StorageDisk } from '@nestjs/storage';
import type { Job, Queue } from 'bullmq';
import { cancelJob } from '../../core/jobs/job-cancel.js';
import { JobIndex, type JobPage } from '../../core/jobs/job-index.js';
import { jobStatusOf } from '../../core/jobs/job-status.js';
import { withTenant } from '../../core/tenancy/tenant-job.js';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import { AccessService } from '../../iam/access/access.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  type Principal,
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';
import type { RecordRegistration } from '../records/records.service.js';
import { tenantFileKey } from '../storage/storage.keys.js';
import { dataTransferConfig } from './data-transfer.config.js';
import type {
  TransferStatus,
  TransfersQuery,
} from './data-transfer.schemas.js';
import {
  type ChildDelimiter,
  type ChildImportMode,
  type ImportColumn,
  type ImportLimits as Limits,
  type ImportProgress,
  TRANSFER_FORMATS,
  type TransferFormat,
  type TransferJob,
  type TransferResult,
} from './data-transfer.types.js';
import {
  CONTENT_TYPES,
  createTemplate,
  type TemplateGuide,
} from './formats.js';
import { type ImportMapping, mappingProblems } from './import-mapping.js';
import { ImportLimits } from './import-limits.js';
import { ListExporters } from './list-exporters.js';
import { OpenTransfers } from './open-transfers.js';
import { RecordTransfers } from './record-transfers.js';
import { TENANT_EXPORT, TenantExport } from './tenant-export.js';
import {
  keptUntil,
  linkWhileKept,
  TRANSFER_KEPT_MS,
} from './transfer-retention.js';

/** The queue of exports and imports. */
export const DATA_TRANSFERS = 'data-transfers';

/** The JobIndex list of a principal's transfers, or of one kind of them. */
const transferList = (kind?: TransferJob['kind']) =>
  kind ? `${DATA_TRANSFERS}:${kind}` : DATA_TRANSFERS;

/** Where a tenant's transfer files live on the private disk (`tenants/<id>/transfers/…`). */
export const transferKey = (tenantId: string, name: string) =>
  tenantFileKey(tenantId, `transfers/${name}`);

/** The time zone of a file's dates: the one asked for, else the user's own, else the deployment's. */
export const readerZone = (
  principal: Principal,
  fallback: string,
  asked?: string | null,
) =>
  asked ?? (principal.kind === 'user' ? principal.timezone : null) ?? fallback;

/** A job's work, before the tenant is added (each kind's own fields). */
type TransferWork = TransferJob extends infer J
  ? J extends TransferJob
    ? Omit<J, 'tenantId'>
    : never
  : never;

/** Reasons a person can act on; anything else (a database error) stays in the logs. */
export class TransferRefused extends Error {}

const SHOWN_REASON = /^\[shown\] /;
/** A failure's message as the job keeps it: marked when it is one for people. */
export const shownReason = (message: string) => `[shown] ${message}`;
/** Ends a transfer its person cancelled (DataTransferService.cancel). */
export class TransferCancelled extends TransferRefused {
  constructor() {
    super('You cancelled it.');
  }
}
/** The reason its job keeps, which tells it from one that failed. */
export const CANCELLED = shownReason(new TransferCancelled().message);
export const publicReason = (reason: string | undefined) =>
  reason && SHOWN_REASON.test(reason)
    ? reason.replace(SHOWN_REASON, '')
    : 'The transfer failed. Check the file, or ask an administrator (the transfer id is in the logs).';

/** How a text that tells people where to go on in their file counts its rows. */
export const ROW_NUMBERS =
  'Row 1 is the first under the header, blank rows are not counted.';

/**
 * Why a transfer failed, for people, and what an import had saved by then:
 * those rows stay, so the whole file imported again would save them twice.
 */
export function failureOf(
  { data, progress }: Pick<Job<TransferJob>, 'data' | 'progress'>,
  reason: string | undefined,
) {
  const parts = [publicReason(reason)];
  if (data.kind === 'import' && !data.dryRun) {
    const {
      imported,
      savedTo = 0,
      refused,
      savingTo,
    } = progress as Partial<ImportProgress>;
    if (imported && savedTo) {
      parts.push(
        `The rows of the file up to row ${savedTo} are done: ${imported} ${data.matchOn ? 'updated' : 'created'}, ${refused} refused. Import only the ones after it.`,
      );
    }
    if (savingTo) {
      parts.push(
        `Rows ${savedTo + 1} to ${savingTo} were being saved when it failed: check whether they are there before you import them.`,
      );
    }
    if (parts.length > 1) parts.push(ROW_NUMBERS);
  }
  return parts.join(' ');
}

/** The records an import's rows made: each created or, with `matchOn`, each updated. */
export const createdOrUpdated = (imported: number, matchOn?: string) => ({
  created: matchOn ? 0 : imported,
  updated: matchOn ? imported : 0,
});

const notFound = (kind: 'export' | 'import', name: string) =>
  new NotFoundException(`Nothing to ${kind} named "${name}".`);

const invalid = (
  message: string,
  errors: { path: string; message: string }[],
) => new BadRequestException({ code: 'validation_failed', message, errors });

/** Where a refusal of the list query is in the request: the `sort`, else a `filters.<field>`. */
const issuePath = (path: string) =>
  path === 'sort' || path.startsWith('sort.') ? 'sort' : `filters.${path}`;

/**
 * Starts exports and imports as jobs on the `data-transfers` queue (a worker
 * does the work, DataTransferProcessor), and tells them to the principal
 * who started them in this tenant, and to nobody else.
 */
@Injectable()
export class DataTransferService {
  constructor(
    @InjectQueue(DATA_TRANSFERS)
    private readonly queue: Queue<TransferJob, TransferResult>,
    private readonly transfers: RecordTransfers,
    private readonly exporters: ListExporters,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly disk: StorageDisk,
    private readonly jobs: JobIndex,
    private readonly limits: ImportLimits,
    private readonly tenantExport: TenantExport,
    private readonly open: OpenTransfers,
    private readonly i18n: I18nService,
    @Inject(dataTransferConfig.KEY)
    private readonly config: ConfigType<typeof dataTransferConfig>,
  ) {}

  /** What the caller may export and import, with the import limits that apply to them. */
  async catalog(principal: Principal) {
    const exports = [];
    const imports = [];
    for (const registration of this.transfers.all()) {
      const { path: name, subject } = registration.declaration;
      if (await this.mayExport(principal, registration)) {
        const readableChildren = await this.transfers.readableChildren(
          principal,
          registration,
        );
        exports.push({
          name,
          subject,
          columns: (
            await this.transfers.exportColumns(registration, principal)
          ).map((c) => c.header ?? c.key),
          formats: [...TRANSFER_FORMATS],
          ...(readableChildren.length && {
            children: readableChildren.map((c) => ({
              prefix: c.prefix,
              name: c.child.declaration.path,
            })),
          }),
        });
      }
      if (await this.transfers.mayImport(principal, registration)) {
        const writableChildren = await this.transfers.writableChildren(
          principal,
          registration,
        );
        imports.push({
          name,
          formats: [...TRANSFER_FORMATS],
          matchKeys: (await this.access.can(principal, 'update', subject))
            ? this.transfers.matchKeys(registration)
            : [],
          columns: await this.transfers.importColumns(principal, registration),
          ...(writableChildren.length && {
            children: writableChildren.map((c) => ({
              prefix: c.prefix,
              name: c.child.declaration.path,
            })),
          }),
          template: `/v1/data/imports/${name}/template`,
        });
      }
    }
    for (const exporter of this.exporters.all()) {
      if (!(await this.exporters.mayExport(principal, exporter))) continue;
      exports.push({
        name: exporter.name,
        label: exporter.label,
        subject: exporter.subject,
        columns: exporter.columns.map((c) => c.header ?? c.key),
        formats: [...TRANSFER_FORMATS],
      });
    }
    return { importLimits: await this.limits.for(principal), exports, imports };
  }

  /** Whether `name` is an export the principal may run. */
  async exportable(principal: Principal, name: string) {
    return (await this.mayExportNamed(principal, name)) ?? false;
  }

  /** The time zone of a file of the principal's: the one asked for, else theirs, else the deployment's. */
  zone(principal: Principal, asked?: string | null) {
    return readerZone(principal, this.config.timezone, asked);
  }

  /** Whether the principal may export a record: read some of it. */
  private mayExport(principal: Principal, registration: RecordRegistration) {
    return this.access.can(principal, 'read', registration.declaration.subject);
  }

  /** Whether the principal may run the export `name`, a record's or a module's own; undefined: there is none. */
  private async mayExportNamed(principal: Principal, name: string) {
    const exporter = this.exporters.find(name);
    if (exporter) return this.exporters.mayExport(principal, exporter);
    const registration = this.transfers.find(name);
    return registration && this.mayExport(principal, registration);
  }

  /**
   * Checks an export as `POST /v1/data/exports` does (its name, the
   * permission, its filters and sort: 400s naming them, a 403
   * `field_forbidden`). Scheduled reports check theirs with it.
   */
  async checkExport(
    principal: Principal,
    name: string,
    filters: Record<string, string> = {},
    sort?: string | null,
  ) {
    const allowed = await this.mayExportNamed(principal, name);
    if (allowed === undefined) throw notFound('export', name);
    if (!allowed) throw new ForbiddenException();
    const exporter = this.exporters.find(name);
    try {
      if (exporter) this.exporters.parse(exporter, filters, sort);
      else {
        await this.transfers.query(
          principal,
          this.transfers.find(name)!,
          filters,
          sort,
        );
      }
    } catch (error) {
      const body =
        error instanceof BadRequestException
          ? (error.getResponse() as {
              errors?: { path: string; message: string }[];
            })
          : undefined;
      if (!body?.errors) throw error;
      throw invalid(
        'The filters are invalid.',
        body.errors.map((issue) => ({
          path: issuePath(issue.path),
          message: issue.message,
        })),
      );
    }
  }

  async startExport(
    principal: RequestPrincipal,
    input: {
      name: string;
      format: TransferFormat;
      filters?: Record<string, string>;
      sort?: string | null;
      timezone?: string | null;
      includeChildren?: boolean;
      /** In the finished event: who asked for it in code (`report:<id>`). */
      tag?: string;
      /** The transfer's id, chosen beforehand (a scheduled report claims its run with it). */
      id?: string;
      /** Added to the `data.export-started` audit entry. */
      details?: Record<string, unknown>;
      /** A schedule starts it, not the person: never refused as one too many, nor counted. */
      scheduled?: boolean;
    },
  ) {
    await this.checkExport(principal, input.name, input.filters, input.sort);
    const work = {
      kind: 'export' as const,
      name: input.name,
      format: input.format,
      filters: input.filters ?? {},
      ...(input.sort && { sort: input.sort }),
      timezone: readerZone(principal, this.config.timezone, input.timezone),
      includeChildren: input.includeChildren ?? true,
      ...(input.tag && { tag: input.tag }),
      principal,
    };
    const options = { id: input.id, details: input.details };
    return input.scheduled
      ? this.enqueue(principal, work, options)
      : this.enqueueOwn(principal, work, options);
  }

  /**
   * Queues a tenant's export for an operator, in the operator's tenant (its
   * file and status are theirs): the route has asked for a recent sign-in
   * and the worker checks the operator again. Never reachable through
   * `startExport`, which only knows the records and `@ListExport()`.
   */
  startTenantExport(
    principal: RequestPrincipal,
    tenantId: string,
    format: TransferFormat,
    details: Record<string, unknown>,
  ) {
    return this.enqueue(
      principal,
      {
        kind: 'export',
        name: TENANT_EXPORT,
        format,
        filters: { tenantId },
        timezone: 'UTC',
        principal,
      },
      { details },
    );
  }

  /** Queues an uploaded file's import; the upload goes when the import is refused. */
  async startImport(
    principal: RequestPrincipal,
    input: {
      name: string;
      key: string;
      format: TransferFormat;
      dryRun: boolean;
      matchOn?: string;
      childMode?: ChildImportMode;
      childDelimiter?: ChildDelimiter;
      mapping?: ImportMapping;
      limits: Limits;
    },
  ) {
    try {
      const registration = this.transfers.find(input.name);
      if (!registration) throw notFound('import', input.name);
      if (
        !(await this.transfers.mayImport(
          principal,
          registration,
          input.matchOn,
        ))
      ) {
        throw new ForbiddenException();
      }
      if (
        input.matchOn &&
        !this.transfers.matchKeys(registration).includes(input.matchOn)
      ) {
        throw new BadRequestException(`Unknown match key "${input.matchOn}".`);
      }
      if (input.mapping) {
        const writable = await this.transfers.writableChildren(
          principal,
          registration,
        );
        const problems = mappingProblems(
          input.mapping,
          await this.transfers.importColumns(principal, registration),
          new Set(writable.map((c) => c.prefix)),
        );
        if (problems.length) throw new BadRequestException(problems.join(' '));
      }
      return await this.enqueueOwn(principal, {
        kind: 'import',
        ...input,
        principal,
      });
    } catch (error) {
      // Any other error may come after the job is queued, which reads the file; the nightly sweep takes one left behind.
      if (error instanceof HttpException) {
        await this.disk.delete(input.key).catch(() => undefined);
      }
      throw error;
    }
  }

  /** Prefixes of embedded child tables writable by `principal` for `name`. */
  async repeatableChildPrefixes(
    principal: Principal,
    name: string,
  ): Promise<Set<string>> {
    const registration = this.transfers.find(name);
    if (!registration) return new Set();
    const writable = await this.transfers.writableChildren(
      principal,
      registration,
    );
    return new Set(writable.map((c) => c.prefix));
  }

  /**
   * The columns the principal may fill when importing `name` (the
   * template's), or a 404 for someone who may not import it: what a saved
   * mapping is checked against.
   */
  async mappableColumns(principal: Principal, name: string) {
    const registration = this.transfers.find(name);
    if (
      !registration ||
      !(await this.transfers.mayImport(principal, registration))
    ) {
      throw notFound('import', name);
    }
    return this.transfers.importColumns(principal, registration);
  }

  /** A file to fill for an import: its columns and an example row, and (Excel) a guide in the reader's language. */
  async template(
    principal: Principal,
    name: string,
    { format, timezone }: { format: TransferFormat; timezone?: string },
  ) {
    const columns = await this.mappableColumns(principal, name);
    const registration = this.transfers.find(name)!;
    const writableChildren = await this.transfers.writableChildren(
      principal,
      registration,
    );
    const zone = readerZone(principal, this.config.timezone, timezone);
    return {
      file: await createTemplate(
        format,
        columns,
        zone,
        this.guide(zone, writableChildren.length > 0),
        undefined,
        { continuationPrefixes: writableChildren.map((c) => c.prefix) },
      ),
      type: CONTENT_TYPES[format],
      filename: `${name}-template.${format}`,
    };
  }

  /** The guide's texts (`dataTransfer.template.*`), in the request's language. */
  private guide(zone: string, hasChildren = false): TemplateGuide {
    const t = (key: string, args: Record<string, unknown> = {}) =>
      this.i18n.translate(`dataTransfer.template.${key}`, { args });
    const format = ({ type, min, max, options }: ImportColumn) => {
      const choices = options?.join(', ');
      switch (type) {
        case 'text':
          if (choices) return t('format.options', { options: choices });
          if (min !== undefined && max !== undefined) {
            return t('format.textRange', { min, max });
          }
          if (max !== undefined) return t('format.textMax', { max });
          return min !== undefined ? t('format.textMin', { min }) : '';
        case 'number':
          if (min !== undefined && max !== undefined) {
            return t('format.numberRange', { min, max });
          }
          if (min !== undefined) return t('format.numberMin', { min });
          if (max !== undefined) return t('format.numberMax', { max });
          return t('format.number');
        case 'list':
          return choices
            ? t('format.listOptions', { options: choices })
            : t('format.list');
        case 'datetime':
          return t('format.datetime', { zone });
        default:
          return t(`format.${type}`);
      }
    };
    const shown = (example: unknown) =>
      example === undefined || example === null
        ? ''
        : Array.isArray(example)
          ? example.join(', ')
          : typeof example === 'object'
            ? JSON.stringify(example)
            : String(example as string | number | boolean);
    return {
      sheets: { data: t('sheets.data'), columns: t('sheets.columns') },
      headers: [
        'column',
        'required',
        'type',
        'format',
        'example',
        'description',
      ].map((key) => t(`headers.${key}`)),
      line: (column) => [
        column.type === 'datetime' ? `${column.name} (${zone})` : column.name,
        t(column.required ? 'yes' : 'no'),
        t(`types.${column.type}`),
        format(column),
        shown(column.example),
        column.description ?? '',
      ],
      note: t(hasChildren ? 'noteWithChildren' : 'note'),
    };
  }

  /**
   * A transfer of this principal in this tenant: its state, progress and
   * result (with links). Another's, or another tenant's (even the same
   * person's), is a 404.
   */
  async status(principal: Principal, id: string) {
    return this.view(principal, await this.own(principal, id));
  }

  /**
   * Cancels a transfer of this principal: one that waits never runs, one
   * that runs is ended by its worker at the next batch, and one that has
   * ended stays as it is. What an import has saved by then stays saved.
   */
  async cancel(principal: RequestPrincipal, id: string) {
    const job = await this.own(principal, id);
    if (await cancelJob(job)) {
      await this.audit.record(principal, {
        action: `data.${job.data.kind}-cancelled`,
        targetType: 'data-transfer',
        targetId: id,
        details: { name: job.data.name },
      });
    }
    return this.view(principal, job);
  }

  private async own(
    principal: Principal,
    id: string,
  ): Promise<Job<TransferJob, TransferResult>> {
    const job = await this.queue.getJob(id);
    if (!job || !this.isOwn(principal, job)) {
      throw new NotFoundException(`Transfer ${id} not found.`);
    }
    return job;
  }

  /** The transfers this principal started in this tenant, newest first, by cursor. */
  list(
    principal: RequestPrincipal,
    query: TransfersQuery,
  ): Promise<JobPage<TransferStatus>> {
    return this.jobs.page(
      transferList(query.kind),
      requireTenantId('A transfer'),
      principal,
      query,
      async (id) => {
        const job = await this.queue.getJob(id);
        return job && this.isOwn(principal, job)
          ? this.view(principal, job)
          : null;
      },
      // Only those in this state: skipped, not forgotten.
      (transfer) =>
        query.status === undefined || transfer.status === query.status,
    );
  }

  private isOwn(principal: Principal, job: Job<TransferJob, TransferResult>) {
    return (
      job.data.tenantId === requireTenantId('A transfer') &&
      principalKey(job.data.principal) === principalKey(principal)
    );
  }

  /**
   * Whether the principal still holds the right its transfer was started
   * with, as the start and the worker check it: a tenant's export
   * (TenantExport.allowed), reading the data (exportable), importing it
   * (mayImport). Without it, the transfer is shown with no links.
   */
  private async mayStillHold(principal: Principal, job: TransferJob) {
    if (job.kind === 'export' && job.name === TENANT_EXPORT) {
      return this.tenantExport.allowed(principal);
    }
    if (job.kind === 'export') return this.exportable(principal, job.name);
    const registration = this.transfers.find(job.name);
    return (
      !!registration &&
      this.transfers.mayImport(principal, registration, job.matchOn)
    );
  }

  /**
   * The one place a transfer's links are signed: for its own principal, only
   * while they still hold its right and while it is kept (TRANSFER_KEPT_MS),
   * never for longer than that. Otherwise it is shown without them.
   */
  private async view(
    principal: Principal,
    read: Job<TransferJob, TransferResult>,
  ): Promise<TransferStatus> {
    let job = read;
    const state = await job.getState();
    if (
      (state === 'completed' && job.returnvalue == null) ||
      (state === 'failed' && job.failedReason == null)
    ) {
      // It finished between the two reads: read it again, with its result.
      job = (await this.queue.getJob(read.id!)) ?? job;
    }
    const finishedAt =
      (state === 'completed' || state === 'failed') && job.finishedOn
        ? job.finishedOn
        : null;
    const base = {
      id: job.id!,
      kind: job.data.kind,
      name: job.data.name,
      format: job.data.format,
      createdAt: new Date(job.timestamp).toISOString(),
      finishedAt:
        finishedAt === null ? null : new Date(finishedAt).toISOString(),
      expiresAt:
        finishedAt === null
          ? null
          : new Date(keptUntil(finishedAt)).toISOString(),
      status: jobStatusOf(state, {
        asked: job.data.cancelled,
        ended: job.failedReason === CANCELLED,
      }),
      progress:
        typeof job.progress === 'object'
          ? (job.progress as Record<string, number>)
          : { processed: 0 },
    };
    if (base.status === 'failed') {
      return { ...base, error: failureOf(job, job.failedReason) };
    }
    if (state !== 'completed') return base;
    const result = job.returnvalue;
    const allowed =
      finishedAt !== null && (await this.mayStillHold(principal, job.data));
    const link = async (key: string) =>
      allowed ? linkWhileKept(this.disk, key, finishedAt) : undefined;
    if (result.kind === 'export') {
      const url = await link(result.key);
      return { ...base, result: { rows: result.rows, ...(url && { url }) } };
    }
    const errorsUrl = result.errorsKey && (await link(result.errorsKey));
    return {
      ...base,
      result: {
        rows: result.rows,
        imported: result.imported,
        ...createdOrUpdated(
          result.imported,
          job.data.kind === 'import' ? job.data.matchOn : undefined,
        ),
        ...(result.childrenImported !== undefined && {
          childrenImported: result.childrenImported,
        }),
        failed: result.failed,
        dryRun: result.dryRun,
        ...(errorsUrl && { errorsUrl }),
        ...(result.stopped && { stopped: result.stopped }),
      },
    };
  }

  /** Queues what a person starts themself, one of the few they may have open (OpenTransfers). */
  private enqueueOwn(
    principal: RequestPrincipal,
    work: TransferWork,
    options: { id?: string; details?: Record<string, unknown> } = {},
  ) {
    return this.open.start(
      this.queue,
      requireTenantId('A transfer'),
      principal,
      (list) => this.enqueue(principal, work, { ...options, lists: [list] }),
    );
  }

  private async enqueue(
    principal: RequestPrincipal,
    work: TransferWork,
    {
      id,
      details,
      lists = [],
    }: {
      id?: string;
      details?: Record<string, unknown>;
      lists?: readonly string[];
    } = {},
  ) {
    const job = withTenant(work) as TransferJob;
    if (!job.tenantId || job.principal.tenantId !== job.tenantId) {
      // A bug, never a caller's choice: the job would run in another tenant.
      throw new Error("A transfer is queued in its principal's tenant only.");
    }
    const jobId = id ?? randomUUID();
    // Listed for its principal before it is queued (an entry whose job never came is skipped).
    await this.jobs.add(
      [transferList(), transferList(job.kind), ...lists],
      job.tenantId,
      job.principal,
      jobId,
    );
    await this.queue.add(job.kind, job, {
      jobId,
      // Never retried blindly: an import could write a group twice.
      attempts: 1,
      removeOnComplete: { age: TRANSFER_KEPT_MS / 1000 },
      removeOnFail: { age: TRANSFER_KEPT_MS / 1000 },
    });
    await this.audit.record(principal, {
      action: `data.${job.kind}-started`,
      targetType: 'data-transfer',
      targetId: jobId,
      details: {
        name: job.name,
        format: job.format,
        ...(job.kind === 'import' && { dryRun: job.dryRun }),
        ...details,
      },
    });
    return { id: jobId, status: 'queued' as const };
  }
}
