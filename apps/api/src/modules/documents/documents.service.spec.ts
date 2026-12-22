import { NotFoundException } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getQueueToken } from '@nestjs/bullmq';
import { I18nService } from '@nestjs/i18n';
import { Test } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { field } from '../fields/field.js';
import { PeopleService } from '../people/people.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import { defineRecord, recordView } from '../records/record.js';
import { Records } from '../records/records.service.js';
import { DocumentTemplates } from './document-templates.js';
import { DocumentsRepository } from './documents.repository.js';
import {
  DOCUMENT_ERRORS,
  DOCUMENTS,
  DocumentsService,
} from './documents.service.js';
import { DocumentSources } from './documents.source.js';
import { PdfRenderer } from './pdf-renderer.js';

const INVOICE = defineRecord({
  subject: 'Invoice',
  path: 'invoices',
  noun: 'invoice',
  table: 'invoices',
  softDelete: false,
  unit: false,
  fields: {
    title: field.string(),
    status: field.enum(['sent_back', 'paid']),
    priority: field.enum(['very_high', 'low']),
    terms: field.enum(['NET30', 'NET60']),
    total: field.money(),
    dueOn: field.date(),
    sentAt: field.datetime(),
    urgent: field.bool(),
    note: field.text().optional(),
    approverId: field.user().optional(),
    formerId: field.user().optional(),
  },
});

vi.mock('../../core/tenancy/tenant-scope.js', async (actual) => ({
  ...(await actual<object>()),
  requireTenantId: () => 't1',
}));

/** DocumentsService's rules on a stubbed repository: no database, no renderer. */
describe('DocumentsService', () => {
  const repository = {
    findById: vi.fn(),
    findIssued: vi.fn(),
    updateIn: vi.fn(),
    deleteOfRecords: vi.fn(),
  };
  const audit = { record: vi.fn() };
  const realtime = { toPrincipal: vi.fn() };
  const store = { findOne: vi.fn() };
  const attachments = { showsFields: vi.fn(), forget: vi.fn() };
  // As the real one: it takes the row, and shows it.
  const presenter = {
    one: (_user: unknown, row: Record<string, unknown>) =>
      Promise.resolve(recordView(INVOICE, row)),
  };
  const templates = { render: vi.fn(), hash: vi.fn() };
  const people = { names: vi.fn() };
  const i18n = { t: vi.fn(), exists: vi.fn(), translate: vi.fn() };
  const user = { kind: 'user', id: 'user-1', tenantId: 't1' } as UserPrincipal;
  const job = { id: 'd1', principal: user, tenantId: 't1' };
  const document = {
    id: 'd1',
    source: 'notes',
    subject: 'Note',
    recordId: 'r1',
    status: 'queued',
    fields: ['title'],
    fileKey: null,
    error: null,
    issuedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const invoice = {
    title: 'Very high',
    status: 'sent_back',
    priority: 'very_high',
    terms: 'NET30',
    totalMinor: 123450n,
    totalCurrency: 'EUR',
    dueOn: '2026-01-31',
    sentAt: new Date('2026-01-31T21:30:00Z'),
    urgent: true,
    note: null,
    approverId: 'user:1',
    formerId: 'user:2',
    updatedAt: new Date(0),
  };
  let service: DocumentsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DocumentsService,
        { provide: DocumentsRepository, useValue: repository },
        { provide: AuditService, useValue: audit },
        { provide: Realtime, useValue: realtime },
        {
          provide: Records,
          useValue: { of: () => ({ store, presenter, declaration: INVOICE }) },
        },
        { provide: AttachmentsService, useValue: attachments },
        {
          provide: DocumentSources,
          useValue: { of: () => ({ record: INVOICE, template: {} }) },
        },
        { provide: DocumentTemplates, useValue: templates },
        { provide: PdfRenderer, useValue: { enabled: true } },
        { provide: PeopleService, useValue: people },
        { provide: I18nService, useValue: i18n },
        { provide: getQueueToken(DOCUMENTS), useValue: {} },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    })
      // Disk and config: unused here.
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(DocumentsService);
  });

  it('answers 404 when the principal may not read every field the document shows', async () => {
    repository.findById.mockResolvedValue(document);
    store.findOne.mockResolvedValue({ id: 'r1' });
    attachments.showsFields.mockResolvedValue(false);
    await expect(service.status(user, 'd1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('gives no link to a document not yet issued', async () => {
    repository.findById.mockResolvedValue(document);
    store.findOne.mockResolvedValue({ id: 'r1' });
    attachments.showsFields.mockResolvedValue(true);
    await expect(service.downloadUrl(user, 'd1', false)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('renders an unclaimable document only when an earlier run issued it', async () => {
    repository.updateIn.mockResolvedValue(undefined);
    repository.findById.mockResolvedValue({
      ...document,
      status: 'completed',
    });
    await expect(
      service.issue(job, user, { final: false }),
    ).resolves.toMatchObject({ id: 'd1', status: 'completed' });

    repository.findById.mockResolvedValue({ ...document, status: 'failed' });
    await expect(
      service.issue(job, user, { final: false }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("writes money, dates, choices and people as text, in the document's language and time zone", async () => {
    repository.updateIn.mockResolvedValue({
      ...document,
      tenantId: '01999999-0000-7000-8000-000000000001',
      locale: 'de',
      timezone: 'Asia/Dubai',
    });
    store.findOne.mockResolvedValue(invoice);
    // One of them has no name here any more (a deleted account).
    people.names.mockImplementation((keys: Iterable<string>) =>
      Promise.resolve(
        new Map([...keys].map((key) => [key, key === 'user:1' ? 'Ada' : null])),
      ),
    );
    // The feature's catalog has a text for one of the choices.
    i18n.t.mockImplementation((key: string) => key);
    i18n.exists.mockImplementation(
      (key: string, locale: string) =>
        key === 'invoices.enums.status.sent_back' && locale === 'de',
    );
    i18n.translate.mockReturnValue('Zurückgeschickt');
    // What the template is given is all this test reads: the run stops there.
    templates.render.mockRejectedValue(new Error('stopped by the test'));

    await expect(service.issue(job, user, { final: false })).rejects.toThrow(
      'stopped by the test',
    );
    const [, { record, rows }] = templates.render.mock.calls[0]!;
    expect(record).toEqual({
      title: 'Very high',
      status: 'Zurückgeschickt',
      priority: 'Very high',
      terms: 'NET30',
      total: '1.234,50\u00a0€',
      dueOn: '31.01.2026',
      sentAt: '01.02.2026, 01:30',
      urgent: 'documents.values.yes',
      note: null,
      approverId: 'Ada',
      formerId: 'user:2',
    });
    // Every field but the title and the empty one, one that reads the same as the title too.
    expect(rows.map((row: { label: string }) => row.label)).toEqual([
      'Status',
      'Priority',
      'Terms',
      'Total',
      'Due on',
      'Sent at',
      'Urgent',
      'Approver',
      'Former',
    ]);
  });

  it('hands out no PDF again once someone in it has another name, or none (a deleted account)', async () => {
    store.findOne.mockResolvedValue(invoice);
    templates.hash.mockResolvedValue('brand and template');
    repository.findIssued.mockResolvedValue({ id: 'd1' });
    const askedFor = async (name: string | null) => {
      people.names.mockResolvedValue(new Map([['user:1', name]]));
      await service.request(user, {
        subject: 'Invoice',
        recordId: 'r1',
        locale: 'en',
      });
      return repository.findIssued.mock.lastCall![0] as { brand: string };
    };
    const ada = await askedFor('Ada');
    expect(await askedFor('Ada')).toEqual(ada);
    expect((await askedFor('Ada King')).brand).not.toBe(ada.brand);
    expect((await askedFor(null)).brand).not.toBe(ada.brand);
  });

  it('fails a document once, held by the run that fails it', async () => {
    repository.updateIn.mockResolvedValueOnce(document);
    await service.fail(job, DOCUMENT_ERRORS.rejected, user, 'token');
    expect(repository.updateIn).toHaveBeenCalledWith(
      'd1',
      ['queued', 'rendering'],
      { status: 'failed', error: DOCUMENT_ERRORS.rejected },
      'token',
    );
    expect(realtime.toPrincipal).toHaveBeenCalledTimes(1);

    repository.updateIn.mockResolvedValueOnce(undefined);
    await service.fail(job, DOCUMENT_ERRORS.rejected, user);
    expect(audit.record).toHaveBeenCalledTimes(1);
  });

  it("leaves the files of forgotten records' documents to their attachments", async () => {
    await service.forget('Note', ['r1']);
    expect(repository.deleteOfRecords).toHaveBeenCalledWith('Note', ['r1']);
    expect(attachments.forget).toHaveBeenCalledWith('Note', ['r1']);
  });
});
