import { createHash, randomUUID } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import { InjectQueue } from '@nestjs/bullmq';
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { I18nService, t } from '@nestjs/i18n';
import { StorageDisk } from '@nestjs/storage';
import { type Queue, UnrecoverableError } from 'bullmq';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import { type PageQuery, toPage } from '../../core/http/pagination.js';
import type { TenantEnvelope } from '../../core/tenancy/tenant-job.js';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  type Principal,
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { Money } from '../money/money.js';
import { formatMoney } from '../money/money.format.js';
import { PeopleService } from '../people/people.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import type { RecordDeclaration } from '../records/record.js';
import { includeNameOf } from '../records/record-relations.js';
import { Records } from '../records/records.service.js';
import { tenantFileKey } from '../storage/storage.keys.js';
import { DocumentTemplates } from './document-templates.js';
import { documentFailed, documentReady } from './documents.events.js';
import { documentsConfig } from './documents.config.js';
import type { DocumentView, RecordDocumentView } from './documents.schemas.js';
import { DocumentSources } from './documents.source.js';
import { DocumentsRepository } from './documents.repository.js';
import type { DocumentRow, DocumentStatus } from './documents.tables.js';
import { PdfRejectedError, PdfRenderer } from './pdf-renderer.js';

/** The queue of documents to render. */
export const DOCUMENTS = 'documents';

/**
 * What a queued render carries: the document, who asked (checked again
 * when it runs), and the tenant both are in (the worker renders in it, and
 * nowhere else).
 */
export interface DocumentJob extends TenantEnvelope {
  readonly tenantId: string;
  id: string;
  principal: RequestPrincipal;
}

/** Why a document failed: the codes of `documents.errors` in the catalog. */
export const DOCUMENT_ERRORS = {
  principalGone: 'principalGone',
  recordGone: 'recordGone',
  rejected: 'rejected',
  unavailable: 'unavailable',
} as const;
type DocumentError = (typeof DOCUMENT_ERRORS)[keyof typeof DOCUMENT_ERRORS];

/** The states a render may claim, and fail from. */
const OPEN: DocumentStatus[] = ['queued', 'rendering'];

/** A document that can't be issued, for a reason people can act on: not retried. */
class DocumentFailure extends Error {
  constructor(readonly code: DocumentError) {
    super(code);
  }
}

/**
 * This run lost its claim to another one, which goes on: the job stops
 * without retries, and its failure must not fail the document (the
 * processor's `failed` handler skips it).
 */
export class DocumentClaimLost extends UnrecoverableError {}

/** Another run claimed the document since this one did. */
class ClaimLost extends Error {
  constructor(id: string) {
    super(`Document ${id} is held by another run: this one stops.`);
  }
}

/**
 * What a PDF is found again by besides its record: the hash of the brand and
 * the template, with the names its people had (a rename or a deleted account
 * changes no record).
 */
const madeWith = (hash: string, people: ReadonlyMap<string, string | null>) =>
  createHash('sha256')
    .update(JSON.stringify([hash, ...people]))
    .digest('hex');

/**
 * Where a run's PDF is on the private disk: one key per run, never shared,
 * under its tenant's prefix.
 */
export const documentKey = (tenantId: string, id: string, runToken: string) =>
  tenantFileKey(tenantId, `documents/${id}/${runToken}.pdf`);

/**
 * Documents issued for records: the template of the record's
 * `forRecord()` is filled with the fields the requester may read, a queue
 * job renders the PDF (Gotenberg, on the workers), and the transaction that
 * completes the job links the file on the private disk. Issued documents
 * never change; asking again issues a new one, unless one already shows the
 * record unchanged as the requester would see it (request()). The requester hears
 * `document.ready` (or `document.failed`) over realtime; anyone who may
 * read the record follows it at GET /v1/documents/{id}.
 */
@Injectable()
export class DocumentsService {
  private readonly logger = new Logger('Documents');

  constructor(
    private readonly repository: DocumentsRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    @InjectQueue(DOCUMENTS) private readonly queue: Queue<DocumentJob>,
    private readonly sources: DocumentSources,
    private readonly records: Records,
    private readonly templates: DocumentTemplates,
    private readonly renderer: PdfRenderer,
    private readonly disk: StorageDisk,
    private readonly audit: AuditService,
    private readonly attachments: AttachmentsService,
    private readonly people: PeopleService,
    private readonly realtime: Realtime,
    private readonly i18n: I18nService,
    @Inject(documentsConfig.KEY)
    private readonly config: ConfigType<typeof documentsConfig>,
  ) {}

  /**
   * Asks for a document of a record: checked now (the record readable),
   * rendered by a worker. 503 `documents_unavailable` while GOTENBERG_URL is
   * unset; 409 `document_pending` while the same requester's document of the
   * record, in the same language, is queued or rendering (one at a time: the
   * partial unique index decides a race). A document issued from the
   * record as it is now (its `updated_at`), with the brand, the template and
   * its people's names as they are now (their hash), in the same language,
   * time zone and readable fields, is answered instead (`completed`): nothing
   * is rendered or stored again, so asking repeatedly costs no storage.
   */
  async request(
    principal: RequestPrincipal,
    request: {
      subject: string;
      recordId: string;
      locale: string;
      ip?: string;
    },
  ) {
    if (!this.renderer.enabled) {
      throw new ServiceUnavailableException({
        code: 'documents_unavailable',
        message: t('documents.unavailable'),
      });
    }
    const source = this.sources.of(request.subject);
    const { store, presenter, declaration } = this.records.of(request.subject);
    // A 404 for a record the requester may not read.
    const found = await store.findOne(request.recordId, {
      visibleTo: principal,
    });
    const tenantId = requireTenantId('A document');
    if (principal.tenantId !== tenantId) {
      // A bug, never a caller's choice: the render would run in another tenant.
      throw new Error("A document is rendered in its requester's tenant only.");
    }
    const timezone =
      (principal.kind === 'user' ? principal.timezone : null) ?? 'UTC';
    const pending = {
      source: source.record.path,
      recordId: request.recordId,
      requestedBy: principalKey(principal),
      locale: request.locale,
    };
    const shown = await presenter.one(principal, found);
    const issued = await this.repository.findIssued({
      subject: request.subject,
      recordId: request.recordId,
      template: source.template.name,
      locale: request.locale,
      timezone,
      fields: shownFields(declaration, shown).sort(),
      brand: madeWith(
        await this.templates.hash(source.template),
        await this.peopleOf(declaration, shown),
      ),
      recordUpdatedAt: found.updatedAt as Date,
    });
    if (issued) {
      await this.audit.record(principal, {
        action: 'document.requested',
        targetType: 'document',
        targetId: issued.id,
        details: {
          source: pending.source,
          subject: request.subject,
          recordId: request.recordId,
          locale: request.locale,
          reused: true,
        },
        ip: request.ip,
      });
      return { id: issued.id, status: 'completed' as const };
    }
    const row = await this.txHost
      .withTransaction(async () => {
        const row = await this.repository.insert({
          ...pending,
          template: source.template.name,
          subject: request.subject,
          timezone,
          status: 'queued',
        });
        await this.audit.record(principal, {
          action: 'document.requested',
          targetType: 'document',
          targetId: row.id,
          details: {
            source: pending.source,
            subject: request.subject,
            recordId: request.recordId,
            locale: request.locale,
          },
          ip: request.ip,
        });
        return row;
      })
      .catch(async (error: unknown) => {
        if (databaseErrorKind(error) !== 'unique_violation') throw error;
        const open = await this.repository.findOpen(pending, OPEN);
        throw new ConflictException({
          code: 'document_pending',
          message: t('documents.pending'),
          id: open?.id,
        });
      });
    try {
      await this.queue.add(
        pending.source,
        { id: row.id, principal, tenantId },
        {
          // The document's id: a job is queued once per document.
          jobId: row.id,
          attempts: this.config.renderAttempts,
          backoff: { type: 'exponential', delay: 1000 },
        },
      );
    } catch (error) {
      await this.fail(
        { id: row.id, principal, tenantId },
        DOCUMENT_ERRORS.unavailable,
      );
      throw error;
    }
    return { id: row.id, status: 'queued' as const };
  }

  /**
   * A page of a record's documents, newest first: in progress, issued and
   * failed. A 404 unless the principal may read the record.
   */
  async list(
    principal: Principal,
    subject: string,
    recordId: string,
    query: PageQuery,
  ) {
    await this.records.of(subject).store.findOne(recordId, {
      visibleTo: principal,
    });
    const rows = await this.repository.ofRecord(subject, recordId, query);
    const page = toPage(rows, query);
    const names = await this.people.names(
      page.items.map((row) => row.requestedBy),
    );
    return {
      ...page,
      items: page.items.map((row) => listed(row, names.get(row.requestedBy))),
    };
  }

  /**
   * A document of a record the principal may read, or a 404: every field it
   * shows too (field-level permissions).
   */
  async status(principal: Principal, id: string): Promise<DocumentView> {
    return view(await this.readable(principal, id));
  }

  /**
   * A short-lived link to the issued PDF, for a principal who may read the
   * record and every field the PDF shows now: else a 404. `inline` shows it
   * in the browser.
   */
  async downloadUrl(principal: Principal, id: string, inline: boolean) {
    const row = await this.readable(principal, id);
    if (row.status !== 'completed' || !row.fileKey) {
      throw new NotFoundException(t('documents.notReady'));
    }
    return this.disk.signedUrl(row.fileKey, {
      expiresIn: '5m',
      filename: row.fileName ?? 'document.pdf',
      disposition: inline ? 'inline' : 'attachment',
    });
  }

  private async readable(principal: Principal, id: string) {
    const row = await this.repository.findById(id);
    if (!row) throw new NotFoundException(t('documents.notFound'));
    try {
      const found = await this.records
        .of(row.subject)
        .store.findOne(row.recordId, { visibleTo: principal });
      // Every field it shows, on this record (a conditional permission too).
      if (
        !(await this.attachments.showsFields(
          principal,
          row.subject,
          found as Record<string, unknown>,
          row.fields,
        ))
      ) {
        throw new NotFoundException();
      }
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new NotFoundException(t('documents.notFound'));
      }
      throw error;
    }
    return row;
  }

  /** The names of the people in a record as shown, by their key: any member may see them. */
  private peopleOf(
    declaration: RecordDeclaration,
    shown: Record<string, unknown>,
  ) {
    return this.people.names(
      shownFields(declaration, shown).flatMap((name) =>
        declaration.fields[name]!.kind === 'user' && shown[name]
          ? [shown[name] as string]
          : [],
      ),
    );
  }

  /**
   * The values the template reads: the record's fields as the requester may
   * read them now (field-level access applied), as text in the document's
   * language and time zone. A record gone or no longer theirs fails the
   * document.
   */
  private async content(principal: RequestPrincipal, row: DocumentRow) {
    const { store, presenter, declaration } = this.records.of(row.subject);
    let shown: Record<string, unknown>;
    let updatedAt: Date;
    try {
      const found = await store.findOne(row.recordId, {
        visibleTo: principal,
      });
      updatedAt = found.updatedAt as Date;
      shown = await presenter.one(principal, found);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new DocumentFailure(DOCUMENT_ERRORS.recordGone);
      }
      throw error;
    }
    const { locale } = row;
    const moment = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: row.timezone,
    });
    const people = await this.peopleOf(declaration, shown);
    const show = (name: string, value: unknown): string => {
      switch (declaration.fields[name]!.kind) {
        case 'money': {
          const { amount, currency } = value as ReturnType<Money['toJSON']>;
          return formatMoney(Money.of(amount, currency), locale);
        }
        case 'date':
          // A calendar day: the same one in every time zone.
          return new Intl.DateTimeFormat(locale, {
            dateStyle: 'medium',
            timeZone: 'UTC',
          }).format(new Date(value as string));
        case 'datetime':
          return moment.format(value as Date);
        case 'bool':
          return this.i18n.t(`documents.values.${value ? 'yes' : 'no'}`, {
            locale,
          });
        case 'enum': {
          // The feature's own text for it, under the key the web app's catalog has.
          const key = `${declaration.path}.enums.${name}.${value as string}`;
          return this.i18n.exists(key, locale)
            ? this.i18n.translate(key, { locale })
            : humanize(value as string);
        }
        case 'user':
          return people.get(value as string) ?? (value as string);
        default:
          // A linked record keeps its id: not all who may read this record, and so its PDF, may read that one.
          return typeof value === 'string' ? value : JSON.stringify(value);
      }
    };
    const record: Record<string, string | null> = {};
    for (const name of shownFields(declaration, shown)) {
      record[name] = shown[name] == null ? null : show(name, shown[name]);
    }
    const titled = Object.keys(record).find((name) => record[name] !== null);
    const title = titled ? record[titled]! : declaration.noun;
    return {
      title,
      fields: Object.keys(record),
      /** The record's `updated_at` as read here: the version the PDF shows. */
      updatedAt,
      people,
      context: {
        title,
        record,
        rows: Object.entries(record)
          .filter(([name, value]) => value !== null && name !== titled)
          .map(([name, value]) => ({
            label: humanize(
              declaration.fields[name]!.kind === 'user'
                ? includeNameOf(name)
                : name,
            ),
            value,
          })),
        labels: {
          document: this.i18n.t('documents.labels.document', {
            locale,
            args: { noun: declaration.noun },
          }),
          issued: this.i18n.t('documents.labels.issued', {
            locale,
            args: { date: moment.format(new Date()) },
          }),
        },
      },
    };
  }

  /**
   * On the worker: renders the document and issues it.
   *
   * Each run claims the document with a token of its own (queued or
   * rendering → rendering, its token), writes its PDF under its own key,
   * and completes the document only while it still holds the claim. A run
   * started twice (a stalled job picked up again while the first still
   * runs) thus issues one PDF: the later claim wins, the other run finds its
   * claim gone, deletes its own file and stops. A document already issued is
   * left as it is; a failed one isn't rendered again. Errors a retry can't
   * fix are UnrecoverableError; the others are retried
   * (DOCUMENTS_RENDER_ATTEMPTS), then the document fails.
   */
  async issue(
    job: DocumentJob,
    principal: RequestPrincipal | null,
    attempt: { final: boolean },
  ): Promise<DocumentView> {
    const token = randomUUID();
    const row = await this.repository.updateIn(job.id, OPEN, {
      status: 'rendering',
      runToken: token,
    });
    if (!row) {
      const now = await this.repository.findById(job.id);
      if (now?.status === 'completed') return view(now); // issued by an earlier run
      throw new UnrecoverableError(
        `Document ${job.id} is ${now ? now.status : 'gone'}: not rendered.`,
      );
    }
    const key = documentKey(row.tenantId, row.id, token);
    let written = false;
    try {
      if (!principal) throw new DocumentFailure(DOCUMENT_ERRORS.principalGone);
      const source = this.sources.of(row.subject);
      const issuedAt = new Date();
      const content = await this.content(principal, row);
      const { html, hash } = await this.templates.render(
        source.template,
        content.context,
        { locale: row.locale, title: content.title },
      );
      const pdf = await this.renderer.render(html, { trace: row.id });
      written = true;
      await this.disk.put(key, pdf, { contentType: 'application/pdf' });
      const fields = [...content.fields].sort();
      const fileName = `${fileNameOf(content.title)}.pdf`;
      const issued = await this.txHost.withTransaction(async () => {
        // Locked first, for the record it is of now: a merge may have moved
        // it since its page was filled, and one about to waits for this.
        const held = await this.repository.updateIn(
          row.id,
          ['rendering'],
          { runToken: token },
          token,
        );
        if (!held) throw new ClaimLost(row.id);
        const { recordId } = held;
        // The PDF becomes a locked attachment of the record, in the same
        // transaction: a lost claim rolls it back with the rest.
        const attachment = await this.attachments.attachStored(
          principal,
          { subject: row.subject, recordId },
          {
            key,
            name: fileName,
            size: pdf.length,
            contentType: 'application/pdf',
          },
          { locked: true, fields },
        );
        const issued = await this.repository.updateIn(
          row.id,
          ['rendering'],
          {
            status: 'completed',
            fileKey: key,
            fileName,
            attachmentId: attachment.id,
            size: pdf.length,
            fields,
            issuedAt,
            brand: madeWith(hash, content.people),
            recordUpdatedAt:
              recordId === row.recordId ? content.updatedAt : null,
            error: null,
          },
          token,
        );
        await this.audit.record(principal, {
          action: 'document.issued',
          targetType: 'document',
          targetId: row.id,
          details: {
            source: row.source,
            subject: row.subject,
            recordId,
            fields,
            size: pdf.length,
          },
        });
        return issued!;
      });
      this.attachments.changed(
        principal,
        { subject: issued.subject, recordId: issued.recordId },
        issued.attachmentId!,
        'added',
        fields,
      );
      written = false; // issued: the file is the document's now
      // After the commit: a client never hears of a document that rolled back.
      this.realtime.toPrincipal(principal, documentReady, {
        id: issued.id,
        subject: issued.subject,
        recordId: issued.recordId,
        attachmentId: issued.attachmentId!,
      });
      this.logger.log('Document issued', {
        id: issued.id,
        source: issued.source,
        size: pdf.length,
      });
      return view(issued);
    } catch (error) {
      // This run's own file, never another's: nothing points at it.
      if (written) await this.disk.delete(key).catch(() => undefined);
      if (error instanceof ClaimLost) {
        this.logger.warn(
          'A document render lost its claim: another run holds it',
          { id: row.id },
        );
        throw new DocumentClaimLost(error.message);
      }
      const final =
        attempt.final ||
        error instanceof UnrecoverableError ||
        error instanceof DocumentFailure;
      this.logger.warn(
        final ? 'A document failed' : 'A document render failed: retrying',
        { id: row.id, error: String(error) },
      );
      if (final) {
        await this.fail(job, reasonOf(error), principal ?? undefined, token);
      }
      throw error instanceof DocumentFailure
        ? new UnrecoverableError(error.message)
        : error;
    }
  }

  /**
   * A document that failed for good: its state and its audit entry in one
   * transaction, then the requester told. Idempotent: only a queued or
   * rendering document fails (with `runToken`, only while that run holds
   * it), so a second call (the worker's failed event after `issue()`'s own)
   * changes, audits and tells nothing.
   */
  async fail(
    job: DocumentJob,
    reason: DocumentError,
    principal: Pick<Principal, 'kind' | 'id'> = job.principal,
    runToken?: string,
  ) {
    const failed = await this.txHost.withTransaction(async () => {
      const failed = await this.repository.updateIn(
        job.id,
        OPEN,
        { status: 'failed', error: reason },
        runToken,
      );
      if (failed) {
        await this.audit.record(principal as Principal, {
          action: 'document.failed',
          targetType: 'document',
          targetId: failed.id,
          details: {
            source: failed.source,
            subject: failed.subject,
            recordId: failed.recordId,
            error: reason,
          },
        });
      }
      return failed;
    });
    if (!failed) return; // issued, failed already, or held by another run
    this.realtime.toPrincipal(principal as Principal, documentFailed, {
      id: failed.id,
      subject: failed.subject,
      recordId: failed.recordId,
      error: reason,
    });
  }

  /**
   * A record is merged into another (DocumentsExtension.merged): its
   * documents move with it in the merge's transaction, those not issued yet
   * too (issue() reads the record a document is of when it needs it). Then
   * the attachments once more: a render completing meanwhile, which the move
   * waited for, may have attached its PDF after their own hook ran.
   */
  async merge(subject: string, from: string, to: string) {
    await this.repository.moveRecord(subject, from, to, OPEN);
    await this.attachments.merge(subject, from, to);
  }

  /**
   * Records are going for good (DocumentsExtension.purged): their documents
   * go with them, in the purge's transaction. A PDF's file is its
   * attachment's and goes with that, never with the document alone: an
   * attachment merged into another record before this one's hook existed
   * still needs it.
   */
  async forget(subject: string, ids: readonly string[]) {
    await this.repository.deleteOfRecords(subject, ids);
    await this.attachments.forget(subject, ids);
  }
}

/** The record's fields a PDF shows: those the requester may read (in `shown`). */
const shownFields = (
  declaration: RecordDeclaration,
  shown: Record<string, unknown>,
) => Object.keys(declaration.fields).filter((name) => name in shown);

const reasonOf = (error: unknown): DocumentError =>
  error instanceof DocumentFailure
    ? error.code
    : error instanceof PdfRejectedError
      ? DOCUMENT_ERRORS.rejected
      : DOCUMENT_ERRORS.unavailable;

/**
 * A field's or a choice's name in words: `publishedAt` → `Published at`,
 * `in_progress` → `In progress`; one in capitals (`EUR`) stays so.
 */
const humanize = (name: string) => {
  const words = (
    /[a-z]/.test(name)
      ? name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
      : name
  ).replace(/[_-]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A title as a file name: no path separators or control characters, at most 100. */
const fileNameOf = (title: string) =>
  Array.from(title)
    .map((char) =>
      char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? ' ' : char,
    )
    .join('')
    .trim()
    .slice(0, 100) || 'document';

/** A document as a record's documents list shows it. */
const listed = (
  row: DocumentRow,
  issuedByName: string | null = null,
): RecordDocumentView => ({
  id: row.id,
  status: row.status,
  template: row.template,
  language: row.locale,
  issuedBy: row.requestedBy,
  issuedByName,
  createdAt: row.createdAt.toISOString(),
  finishedAt:
    row.status === 'completed'
      ? (row.issuedAt ?? row.updatedAt).toISOString()
      : row.status === 'failed'
        ? row.updatedAt.toISOString()
        : null,
  error: row.error ? t(`documents.errors.${row.error}`) : null,
  errorCode: row.error,
});

const view = (row: DocumentRow): DocumentView => ({
  id: row.id,
  source: row.source,
  subject: row.subject,
  recordId: row.recordId,
  locale: row.locale,
  status: row.status,
  fileName: row.fileName,
  attachmentId: row.attachmentId,
  size: row.size,
  error: row.error ? t(`documents.errors.${row.error}`) : null,
  errorCode: row.error,
  issuedAt: row.issuedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});
