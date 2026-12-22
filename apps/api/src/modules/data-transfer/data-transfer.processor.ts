import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TransactionHost } from '@nestjs-cls/transactional';
import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { StorageDisk } from '@nestjs/storage';
import type { Job } from 'bullmq';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { reportError } from '../../core/observability/report-error.js';
import { Events } from '../../core/outbox/events.js';
import { inTenantOf, TenantWorkerHost } from '../../core/tenancy/tenant-job.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { Realtime } from '../realtime/realtime.service.js';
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
  expandChildEntries,
  isBlankCell,
  isContiguousKeyContinuation,
  MAX_CHILDREN_PER_PARENT,
  parentFieldConflicts,
  parentHasData,
  splitRowByPrefixes,
} from './child-grouping.js';
import {
  createdOrUpdated,
  DATA_TRANSFERS,
  failureOf,
  publicReason,
  ROW_NUMBERS,
  shownReason,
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
import { MappingError } from './import-mapping.js';
import { PrincipalNow } from './principal-now.js';
import {
  TENANT_EXPORT,
  TENANT_EXPORT_COLUMNS,
  TenantExport,
} from './tenant-export.js';
import { TRANSFER_LINK_TTL_MS } from './transfer-retention.js';
import { bodyOf, importSchema } from './record-transfer.js';
import {
  type EmbeddedChild,
  ImportBroke,
  type ImportChildRow,
  type ImportGroup,
  RecordTransfers,
} from './record-transfers.js';

type ExportJob = Extract<TransferJob, { kind: 'export' }>;
type ImportJob = Extract<TransferJob, { kind: 'import' }>;

interface ChildImportContext {
  embed: EmbeddedChild;
  allowedFields: Set<string>;
  schema: ReturnType<typeof importSchema>;
  addOns: (record: Record<string, unknown>) => Record<string, unknown>;
  addOnIssues?: (
    body: Record<string, unknown>,
    mode: 'create' | 'update',
  ) => { path: string; message: string }[];
  referenced: (
    body: Record<string, unknown>,
  ) => Promise<{ path: string; message: string }[]>;
}

interface ActiveParentGroup {
  row: number;
  to: number;
  match?: string;
  rawParent: Record<string, unknown>;
  body?: Record<string, unknown>;
  failed: boolean;
  errors: ImportRowError[];
  children: Map<string, ImportChildRow[]>;
  totalChildren: number;
  seenWithinKeys: Map<string, Set<string>>;
  seenChildIds: Map<string, Set<string>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/**
 * Runs exports and imports on the workers, in the tenant the job was
 * started in (TenantWorkerHost). The principal is looked up again first: a
 * user deactivated meanwhile, or no longer a member, gets nothing. When a
 * transfer ends, `transferFinished` is published (a scheduled report mails
 * its file): on completion here, on a failure for good in `onFailed`,
 * which also hears a job BullMQ fails itself (its worker died mid-run).
 */
// maxStalledCount 0: an import whose worker was lost (a redeploy mid-way)
// fails instead of starting over from row 1 and creating its committed
// groups again; onFailed then reports it, with what its progress says it saved.
@Processor(DATA_TRANSFERS, { concurrency: 2, maxStalledCount: 0 })
export class DataTransferProcessor extends TenantWorkerHost<
  TransferJob,
  TransferResult
> {
  private readonly logger = new Logger('DataTransfer');

  constructor(
    private readonly transfers: RecordTransfers,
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

  /** Failed for good (one attempt), or failed by BullMQ for stalling: the event says so. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<TransferJob> | undefined, error: Error) {
    if (!job) return;
    this.logger.warn('A transfer failed', { id: job.id, error: error.message });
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
        status: 'failed',
        error: error.message,
      });
    }).catch((failure: unknown) =>
      this.logger.error('A failed transfer could not be announced', {
        id: job.id,
        error: String(failure),
      }),
    );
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
    if (name === TENANT_EXPORT) {
      // The operators' export of a whole tenant: checked again, the operator may have lost the right since.
      const tenantId = filters.tenantId;
      if (!tenantId || !(await this.tenantExport.allowed(principal))) {
        throw new TransferRefused('Nothing to export named "tenant".');
      }
      columns = TENANT_EXPORT_COLUMNS;
      pages = this.tenantExport.batches(tenantId);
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
        for await (const batch of pages) {
          await write(batch);
          rows += batch.length;
          await job.updateProgress({ processed: rows });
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
    const {
      name,
      format,
      key,
      dryRun,
      matchOn,
      childMode = 'merge',
      childDelimiter,
      mapping,
      limits,
    } = job.data;
    const tenantId = job.data.tenantId!;
    // A payload naming another key (another tenant's file) is refused, neither read nor deleted.
    if (!isTenantFileKey(tenantId, key)) {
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
    const { declaration } = registration;
    // Read once: every row of a file is checked against the same fields.
    const columns = await this.transfers.importColumns(principal, registration);
    const allowed = new Set(columns.map((column) => column.name));
    const schema = importSchema(declaration);
    // What add-ons put in a row's body besides its fields (custom values).
    const addOns = await this.transfers.importReader(registration);
    // A dry run writes nothing, so the add-ons' hooks never see its rows:
    // their check runs here instead, with the same errors.
    const addOnIssues = dryRun
      ? await this.transfers.importCheck(registration)
      : undefined;
    // A reference's cell may name its record by its key: the id it stands for.
    const referenced = this.transfers.referenceReader(principal, registration);
    const dateColumns = new Set(
      columns.filter((column) => column.type === 'date').map((c) => c.name),
    );
    const embeds = this.transfers.embeddedChildren(registration);
    const allPrefixes = new Set(embeds.map((embed) => embed.prefix));
    const childContexts = new Map<string, ChildImportContext>();
    if (embeds.length > 0) {
      for (const embed of await this.transfers.writableChildren(
        principal,
        registration,
      )) {
        const ownCols = await this.transfers.ownImportColumns(
          principal,
          embed.child,
        );
        const allowedFields = new Set(ownCols.map((c) => c.name));
        allowedFields.delete(embed.field);
        childContexts.set(embed.prefix, {
          embed,
          allowedFields,
          schema: importSchema(embed.child.declaration).omit({
            [embed.field]: true,
          } as never),
          addOns: await this.transfers.importReader(embed.child),
          addOnIssues: dryRun
            ? await this.transfers.importCheck(embed.child)
            : undefined,
          referenced: this.transfers.referenceReader(principal, embed.child),
        });
      }
    }
    const action = matchOn ? 'update' : 'create';
    let errors: ImportRowError[] = [];
    const pending: ImportGroup[] = [];
    const seen = new Set<string>();
    let rows = 0;
    let imported = 0;
    let childrenImported = 0;
    let savedTo = 0;
    let lost = false;
    let usesChildren: boolean | undefined;
    let active: ActiveParentGroup | null = null;
    // Why it ended before the end of the file (a limit, or it broke). Not a
    // failure: groups already written stay, so the import finishes and its
    // result and errors file say what went in, rather than a bare failure
    // inviting a re-import.
    let stopped: ImportRowError | undefined;
    const refuse = (refused: ImportRowError[]) => errors.push(...refused);
    const refusedRows = (upTo = Infinity) =>
      new Set(errors.flatMap(({ row }) => (row <= upTo ? [row] : []))).size;
    const progress = (savingTo?: number) =>
      job.updateProgress({
        processed: rows,
        imported,
        failed: errors.length,
        savedTo,
        refused: refusedRows(savedTo),
        savingTo,
      } satisfies ImportProgress);
    // Never what ends an import: its next commit needs Redis to answer anyway.
    const tell = () => progress().catch(() => undefined);
    const flush = async () => {
      if (!pending.length) return;
      const groups = pending.splice(0);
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
              lost = !(await job.extendLock(
                token,
                this.worker.opts.lockDuration!,
              ));
              if (lost) throw new Error('The import lost its lock.');
              await progress(to);
            },
          })) {
        imported += saved.written;
        childrenImported += saved.childrenWritten;
        savedTo = saved.to;
        refuse(saved.errors);
        await tell();
      }
    };
    const finalizeActive = async () => {
      if (!active) return;
      const closing = active;
      active = null;
      if (closing.failed) {
        refuse(closing.errors);
        return;
      }
      pending.push({
        row: closing.row,
        to: closing.to,
        body: closing.body!,
        match: closing.match,
        children: closing.children,
      });
      if (pending.length >= GROUP) await flush();
    };
    const validateParent = async (
      row: number,
      parentRecord: Record<string, unknown>,
    ): Promise<{
      body?: Record<string, unknown>;
      errors: ImportRowError[];
    }> => {
      const body = bodyOf(declaration, parentRecord, { matched: !!matchOn });
      const forbidden = Object.keys(body).filter(
        (field) => !allowed.has(field),
      );
      if (forbidden.length) {
        return {
          errors: forbidden.map((field) => ({
            row,
            path: field,
            message: 'You may not set this field.',
          })),
        };
      }
      const unknown = await referenced(body);
      if (unknown.length) {
        return { errors: unknown.map((issue) => ({ row, ...issue })) };
      }
      const parsed = (matchOn ? schema.partial() : schema).safeParse(body);
      if (!parsed.success) {
        return {
          errors: parsed.error.issues.map((issue) => ({
            row,
            path: issue.path.join('.'),
            message: issue.message,
          })),
        };
      }
      const fullBody = { ...parsed.data, ...addOns(parentRecord) };
      if (dryRun && addOnIssues) {
        const issues = addOnIssues(addOns(parentRecord), action);
        if (issues.length) {
          return { errors: issues.map((issue) => ({ row, ...issue })) };
        }
      }
      return { body: fullBody, errors: [] };
    };
    const continuesGroup = (
      current: ActiveParentGroup,
      parentRecord: Record<string, unknown>,
    ) => {
      if (!parentHasData(parentRecord, declaration, matchOn)) return true;
      return isContiguousKeyContinuation(
        current.rawParent,
        parentRecord,
        declaration,
        matchOn,
      );
    };
    try {
      const before = job.progress as Partial<ImportProgress>;
      if (!dryRun && (before.imported || before.savingTo)) {
        throw new TransferRefused(
          'This import was already run: it is not run again.',
        );
      }
      const { body } = await this.disk.get(key);
      // The job's size limit, on the bytes read (the upload was refused past it already).
      let size = 0;
      const sized = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > limits.maxBytes) {
            callback(
              new TransferRefused(
                `The file is larger than the ${limits.maxBytes} byte limit.`,
              ),
            );
          } else {
            callback(null, chunk);
          }
        },
      });
      pipeline(body, sized).catch(() => undefined);
      for await (const { row, record } of readRecords(format, sized, {
        dateColumns,
        mapping,
        repeatablePrefixes: new Set(childContexts.keys()),
      })) {
        if (row === 1) {
          if (matchOn && !Object.hasOwn(record, matchOn)) {
            throw new TransferRefused(
              `The file is missing the match column "${matchOn}".`,
            );
          }
          usesChildren =
            embeds.length > 0 &&
            Object.keys(record).some((header) => {
              const dot = header.indexOf('.');
              return dot > 0 && allPrefixes.has(header.slice(0, dot));
            });
        }
        const limit =
          row > limits.maxRows
            ? `${limits.maxRows} row limit`
            : errors.length > MAX_ERRORS
              ? `${MAX_ERRORS} error limit`
              : undefined;
        if (limit) {
          if (usesChildren && active) {
            const { parentRecord } = splitRowByPrefixes(record, allPrefixes);
            if (continuesGroup(active, parentRecord)) {
              const discarded = active;
              active = null;
              refuse([
                {
                  row: discarded.row,
                  path: '',
                  message: `The parent group spans past the ${limit} and was not imported.`,
                },
              ]);
            } else {
              await finalizeActive();
            }
          }
          stopped = {
            row,
            path: '',
            message: `The file has more than the ${limit}: this row and the ones after it were not read. ${ROW_NUMBERS}`,
          };
          break;
        }
        rows = row;
        if (!usesChildren) {
          let match: string | undefined;
          if (matchOn) {
            const cellKey = record[matchOn];
            match = (
              typeof cellKey === 'string'
                ? cellKey
                : JSON.stringify(cellKey ?? '')
            ).trim();
            if (!match) {
              refuse([
                { row, path: matchOn, message: 'A match key is required.' },
              ]);
              continue;
            }
            if (seen.has(match)) {
              refuse([
                {
                  row,
                  path: matchOn,
                  message: `The ${matchOn} is repeated in this file.`,
                },
              ]);
              continue;
            }
            seen.add(match);
          }
          const validated = await validateParent(row, record);
          if (validated.errors.length) {
            refuse(validated.errors);
          } else {
            pending.push({
              row,
              to: row,
              body: validated.body!,
              match,
              children: new Map(),
            });
            if (pending.length >= GROUP) await flush();
          }
        } else {
          const { parentRecord, childrenByPrefix } = splitRowByPrefixes(
            record,
            allPrefixes,
          );
          if (active && continuesGroup(active, parentRecord)) {
            active.to = row;
            const conflicts = parentFieldConflicts(
              active.rawParent,
              parentRecord,
              declaration,
              matchOn,
            );
            if (conflicts.length) {
              active.failed = true;
              active.errors.push(
                ...conflicts.map((c) => ({
                  row,
                  path: c.field,
                  message: c.message,
                })),
              );
            }
          } else {
            await finalizeActive();
            const match = matchOn
              ? (() => {
                  const rawKey = parentRecord[matchOn];
                  return (
                    typeof rawKey === 'string'
                      ? rawKey
                      : JSON.stringify(rawKey ?? '')
                  ).trim();
                })()
              : undefined;
            const hasParent = parentHasData(parentRecord, declaration, matchOn);
            const nextGroup: ActiveParentGroup = {
              row,
              to: row,
              match,
              rawParent: parentRecord,
              failed: false,
              errors: [],
              children: new Map(),
              totalChildren: 0,
              seenWithinKeys: new Map(),
              seenChildIds: new Map(),
            };
            if (!hasParent && (!matchOn || !match)) {
              nextGroup.failed = true;
              nextGroup.errors.push({
                row,
                path: matchOn ?? '',
                message: matchOn
                  ? 'A match key is required.'
                  : 'A parent row is required before child rows.',
              });
            } else if (matchOn && !match) {
              nextGroup.failed = true;
              nextGroup.errors.push({
                row,
                path: matchOn,
                message: 'A match key is required.',
              });
            } else if (matchOn && seen.has(match!)) {
              nextGroup.failed = true;
              nextGroup.errors.push({
                row,
                path: matchOn,
                message: `The ${matchOn} is repeated in this file.`,
              });
            } else {
              if (matchOn) seen.add(match!);
              const validated = await validateParent(row, parentRecord);
              if (validated.errors.length) {
                nextGroup.failed = true;
                nextGroup.errors.push(...validated.errors);
              } else {
                nextGroup.body = validated.body;
              }
            }
            active = nextGroup;
          }

          for (const [prefix, entry] of childrenByPrefix) {
            if (!entry.hasData) continue;
            const ctx = childContexts.get(prefix);
            if (!ctx) {
              active.failed = true;
              for (const [field, value] of Object.entries(entry.raw)) {
                const blank = Array.isArray(value)
                  ? value.every((item) => isBlankCell(item))
                  : isBlankCell(value);
                if (blank) continue;
                active.errors.push({
                  row,
                  path: `${prefix}.${field}`,
                  message: 'You may not set this field.',
                });
              }
              continue;
            }
            const expanded = expandChildEntries(entry.raw, childDelimiter);
            const singleEntry =
              expanded.length === 1 && expanded[0] === entry.raw;
            for (const childRaw of expanded) {
              if (active.totalChildren >= MAX_CHILDREN_PER_PARENT) {
                active.failed = true;
                active.errors.push({
                  row,
                  path: prefix,
                  message: `At most ${MAX_CHILDREN_PER_PARENT} child rows per parent.`,
                });
                break;
              }
              const rowChildId = singleEntry ? entry.childId : undefined;
              const childErrors: ImportRowError[] = [];
              if (matchOn && rowChildId) {
                if (!UUID.test(rowChildId)) {
                  childErrors.push({
                    row,
                    path: `${prefix}.id`,
                    message: 'Invalid id.',
                  });
                } else {
                  const seenIds =
                    active.seenChildIds.get(prefix) ?? new Set<string>();
                  if (seenIds.has(rowChildId)) {
                    childErrors.push({
                      row,
                      path: `${prefix}.id`,
                      message: 'Duplicate child id in the same parent group.',
                    });
                  }
                  seenIds.add(rowChildId);
                  active.seenChildIds.set(prefix, seenIds);
                }
              }
              if (
                Object.hasOwn(childRaw, ctx.embed.field) &&
                !isBlankCell(childRaw[ctx.embed.field])
              ) {
                childErrors.push({
                  row,
                  path: `${prefix}.${ctx.embed.field}`,
                  message: 'You may not set this field.',
                });
              }
              const childAction = matchOn && rowChildId ? 'update' : 'create';
              const childBody = bodyOf(ctx.embed.child.declaration, childRaw, {
                matched: childAction === 'update',
              });
              delete childBody[ctx.embed.field];
              const forbidden = Object.keys(childBody).filter(
                (field) => !ctx.allowedFields.has(field),
              );
              if (forbidden.length) {
                for (const field of forbidden) {
                  childErrors.push({
                    row,
                    path: `${prefix}.${field}`,
                    message: 'You may not set this field.',
                  });
                }
              }
              const unknown =
                forbidden.length === 0 ? await ctx.referenced(childBody) : [];
              for (const issue of unknown) {
                childErrors.push({
                  row,
                  path: `${prefix}.${issue.path}`,
                  message: issue.message,
                });
              }
              const parsed = (
                childAction === 'update' ? ctx.schema.partial() : ctx.schema
              ).safeParse(childBody);
              if (
                !parsed.success &&
                forbidden.length === 0 &&
                !unknown.length
              ) {
                for (const issue of parsed.error.issues) {
                  childErrors.push({
                    row,
                    path: issue.path.length
                      ? `${prefix}.${issue.path.join('.')}`
                      : prefix,
                    message: issue.message,
                  });
                }
              }
              if (
                childErrors.length === 0 &&
                parsed.success &&
                ctx.embed.withinKey
              ) {
                const withinVal = (parsed.data as Record<string, unknown>)[
                  ctx.embed.withinKey
                ];
                if (withinVal !== undefined && withinVal !== null) {
                  const seenKeys =
                    active.seenWithinKeys.get(prefix) ?? new Set<string>();
                  const asKey =
                    typeof withinVal === 'string' ||
                    typeof withinVal === 'number'
                      ? String(withinVal)
                      : JSON.stringify(withinVal);
                  if (seenKeys.has(asKey)) {
                    childErrors.push({
                      row,
                      path: `${prefix}.${ctx.embed.withinKey}`,
                      message: `Duplicate ${ctx.embed.withinKey} in this parent group.`,
                    });
                  } else {
                    seenKeys.add(asKey);
                    active.seenWithinKeys.set(prefix, seenKeys);
                  }
                }
              }
              const childAddOnBody = ctx.addOns(childRaw);
              if (childErrors.length === 0 && dryRun && ctx.addOnIssues) {
                for (const issue of ctx.addOnIssues(
                  childAddOnBody,
                  childAction,
                )) {
                  childErrors.push({
                    row,
                    path: issue.path ? `${prefix}.${issue.path}` : prefix,
                    message: issue.message,
                  });
                }
              }
              if (childErrors.length) {
                active.failed = true;
                active.errors.push(...childErrors);
              } else if (parsed.success) {
                active.totalChildren++;
                const list = active.children.get(prefix) ?? [];
                list.push({
                  row,
                  prefix,
                  childId: matchOn ? rowChildId : undefined,
                  body: { ...parsed.data, ...childAddOnBody },
                });
                active.children.set(prefix, list);
              }
            }
          }
        }
        if (row % PROGRESS_EVERY === 0) {
          await tell();
          this.realtime.toPrincipal(principal, dataProgress, {
            id: job.id!,
            name,
            kind: 'import',
            processed: rows,
            imported,
            failed: errors.length,
          });
        }
      }
      await finalizeActive();
      await flush();
    } catch (error) {
      const { row, cause, inDoubt } =
        error instanceof ImportBroke ? error : new ImportBroke(rows, error);
      // Nothing is saved, or it is not known here what is: it fails.
      if (dryRun || !imported || inDoubt || lost) throw cause;
      rows = savedTo;
      errors = errors.filter((refused) => refused.row <= savedTo);
      stopped = {
        row: savedTo + 1,
        path: '',
        message: `${publicReason((marked(cause) as Error).message)} It got as far as row ${row}: the rows from row ${savedTo + 1} on are left to import. ${ROW_NUMBERS}`,
      };
      this.logger.warn('An import stopped part-way', {
        id: job.id,
        row,
        error: String(cause),
      });
      reportError(cause);
    } finally {
      // The upload was only a means: it goes, whatever happened.
      await this.disk.delete(key).catch(() => undefined);
    }
    if (stopped) errors.push(stopped);
    let errorsKey: string | undefined;
    if (errors.length) {
      errorsKey = transferKey(tenantId, `${job.id}-errors.csv`);
      await this.writeFile(
        errorsKey,
        'csv',
        [{ key: 'row' }, { key: 'path', header: 'field' }, { key: 'message' }],
        (write) => write(errors as unknown as Record<string, unknown>[]),
      );
    }
    const failed = refusedRows();
    const ended = stopped && {
      stopped: { row: stopped.row, message: stopped.message },
    };
    await this.audit.record(principal, {
      action: dryRun ? 'data.import-checked' : 'data.imported',
      targetType: 'data-transfer',
      targetId: job.id,
      details: { name, format, rows, imported, failed, action },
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
      ...(usesChildren && { childrenImported }),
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
