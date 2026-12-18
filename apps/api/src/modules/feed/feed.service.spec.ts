import { Test } from '@nestjs/testing';
import { AccessService, abilityOf } from '../../iam/access/access.service.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import {
  NO_UNITS,
  type PermissionInput,
} from '../../iam/access/permissions.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { field } from '../fields/field.js';
import { defineRecord, recordTable } from '../records/record.js';
import { recordPermissions } from '../records/record.permissions.js';
import { WebhookCatalog } from '../webhooks/webhook-catalog.js';
import { FeedRepository } from './feed.repository.js';
import { FeedService } from './feed.service.js';

/** FeedService's read rules on a stubbed repository: no database. */
describe('FeedService.read', () => {
  const repository = { head: vi.fn(), after: vi.fn() };
  const access = {
    can: vi.fn(),
    redact: vi.fn((_u, _a, _s, data: unknown) => data),
  };
  const catalog = {
    find: vi.fn((type: string) =>
      type === 'note.created' ? { subject: 'Note' } : undefined,
    ),
  };
  const user = { kind: 'user', id: 'user-1' } as UserPrincipal;
  const row = (position: number, type = 'note.created') => ({
    id: `e${position}`,
    position,
    type,
    data: { id: `n${position}` },
    occurredAt: new Date(0),
  });
  let service: FeedService;

  beforeEach(async () => {
    vi.clearAllMocks();
    access.can.mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({
      providers: [
        FeedService,
        { provide: FeedRepository, useValue: repository },
        { provide: AccessService, useValue: access },
        { provide: WebhookCatalog, useValue: catalog },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(FeedService);
  });

  it('moves the cursor past what the reader may not read, and past an undeclared type', async () => {
    repository.head.mockResolvedValue(3);
    repository.after.mockResolvedValue([row(2), row(3, 'gone.type')]);
    access.can.mockResolvedValueOnce(false);
    await expect(service.read(user, { cursor: 1, limit: 2 })).resolves.toEqual({
      items: [],
      nextCursor: '3',
      hasMore: true,
    });
  });

  it('stops a page at a hole', async () => {
    repository.head.mockResolvedValue(4);
    repository.after.mockResolvedValue([row(1), row(2), row(4)]);
    const page = await service.read(user, { limit: 3 });
    expect(page.items.map((item) => item.cursor)).toEqual(['1', '2']);
    expect(page.nextCursor).toBe('2');
  });

  it('answers 410 when the events after the cursor were swept', async () => {
    repository.head.mockResolvedValue(9);
    repository.after.mockResolvedValue([row(6)]);
    await expect(service.read(user, { cursor: 3, limit: 5 })).rejects.toThrow(
      expect.objectContaining({ status: 410 }),
    );
    repository.after.mockResolvedValue([]);
    await expect(service.read(user, { cursor: 3, limit: 5 })).rejects.toThrow(
      expect.objectContaining({ status: 410 }),
    );
  });

  it('answers 400 for a cursor past the head, and an empty page at it', async () => {
    repository.head.mockResolvedValue(3);
    repository.after.mockResolvedValue([]);
    await expect(service.read(user, { cursor: 4, limit: 5 })).rejects.toThrow(
      expect.objectContaining({ status: 400 }),
    );
    await expect(service.read(user, { cursor: 3, limit: 5 })).resolves.toEqual({
      items: [],
      nextCursor: '3',
      hasMore: false,
    });
  });
});

/** A record event's conditions on a real AccessService: money is one object in the data, two columns in the conditions. */
describe('FeedService.read, a money condition', () => {
  const INVOICE = defineRecord({
    subject: 'FeedInvoice',
    path: 'feed-invoices',
    noun: 'invoice',
    table: 'test_feed_invoices',
    softDelete: false,
    unit: false,
    fields: { total: field.money(), note: field.string().optional() },
  });
  const invoices = recordTable(INVOICE);
  const catalog = PermissionCatalog.of(
    recordPermissions(INVOICE, invoices, {
      fields: { note: {} },
      conditions: {
        inEuros: { where: () => [[invoices.totalCurrency, 'EUR']] },
      },
      actions: { read: ['mine', 'inEuros'] },
    }),
  );
  const user = { kind: 'user', id: 'user-1' } as UserPrincipal;

  const access = new AccessService(
    ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
      typeof AccessService
    >),
  );
  const holding = (...permissions: PermissionInput[]) =>
    vi
      .spyOn(access as unknown as { load(): unknown }, 'load')
      .mockResolvedValue({
        ability: abilityOf(catalog, user, permissions, NO_UNITS),
      });
  const event = (position: number, currency: string) => ({
    id: `e${position}`,
    position,
    type: 'feed_invoice.created',
    data: {
      id: currency,
      ownerId: 'user:someone',
      total: { amount: '10.00', currency },
      note: 'paid',
    },
    occurredAt: new Date(0),
  });
  const service = new FeedService(
    ...([
      {
        head: async () => 2,
        after: async () => [event(1, 'EUR'), event(2, 'USD')],
      },
      {},
      { find: () => ({ subject: INVOICE.subject, record: INVOICE }) },
      access,
      {},
    ] as unknown as ConstructorParameters<typeof FeedService>),
  );
  const read = { subject: INVOICE.subject, action: 'read' };
  const inEuros = { ...read, conditions: [{ key: 'inEuros' }] };

  it('shows the events of the records the reader may read in euros only', async () => {
    holding(inEuros);
    const page = await service.read(user, { limit: 2 });
    expect(page.items.map((item) => item.data)).toEqual([event(1, 'EUR').data]);
  });

  it('shows a field its condition grants in euros only', async () => {
    holding({ ...read, conditions: [], fields: [] }, inEuros);
    const page = await service.read(user, { limit: 2 });
    expect(page.items.map((item) => item.data)).toEqual([
      event(1, 'EUR').data,
      { ...event(2, 'USD').data, note: undefined },
    ]);
  });
});
