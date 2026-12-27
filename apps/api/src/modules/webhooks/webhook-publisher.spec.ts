import { z } from 'zod';
import { AccessService, abilityOf } from '../../iam/access/access.service.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import {
  NO_UNITS,
  type PermissionInput,
} from '../../iam/access/permissions.js';
import { field } from '../fields/field.js';
import { defineRecord, recordTable } from '../records/record.js';
import { recordPermissions } from '../records/record.permissions.js';
import { WebhookPublisher } from './webhook-publisher.js';

vi.mock('../../core/tenancy/tenant-scope.js', () => ({
  currentTenantScope: () => ({ tenantId: 'tenant-1' }),
}));

const INVOICE = defineRecord({
  subject: 'HookedInvoice',
  path: 'hooked-invoices',
  noun: 'invoice',
  table: 'test_hooked_invoices',
  softDelete: false,
  unit: false,
  fields: { total: field.money(), note: field.string().optional() },
});
const invoices = recordTable(INVOICE);

/** A record event's conditions on a real AccessService: money is one object in the data, two columns in the conditions. */
describe('WebhookPublisher, a money condition', () => {
  const catalog = PermissionCatalog.of(
    recordPermissions(INVOICE, invoices, {
      fields: { note: {} },
      conditions: {
        inEuros: { where: () => [[invoices.totalCurrency, 'EUR']] },
      },
      actions: { read: ['mine', 'inEuros'] },
    }),
  );
  const access = new AccessService(
    ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
      typeof AccessService
    >),
  );
  const holding = (...permissions: PermissionInput[]) =>
    vi
      .spyOn(access as unknown as { load(client: never): unknown }, 'load')
      .mockImplementation((client: never) => ({
        ability: abilityOf(catalog, client, permissions, NO_UNITS),
      }));
  const dispatch = vi.fn();
  const publisher = new WebhookPublisher(
    ...([
      {
        subscribers: async () => [{ id: 'client-1', name: 'Books' }],
        tenantScopedClientIds: async () => new Set(['client-1']),
      },
      {
        tx: {},
        withTransaction: (work: () => unknown) => work(),
      },
      { dispatch },
      { announce: vi.fn() },
      access,
      { withoutEncrypted: (payload: unknown) => payload },
    ] as unknown as ConstructorParameters<typeof WebhookPublisher>),
  );
  const definition = {
    event: { type: 'hooked_invoice.created' },
    description: 'An invoice was created.',
    data: z.looseObject({}),
    subject: INVOICE.subject,
    record: INVOICE,
  };
  const record = (currency: string) => ({
    id: currency,
    ownerId: 'user:someone',
    total: { amount: '10.00', currency },
    note: 'paid',
  });
  /** The data each currency's event sends the client: undefined when none. */
  const sent = async (currency: string) => {
    dispatch.mockClear();
    await publisher.publish(
      definition as never,
      {
        subject: INVOICE.subject,
        id: currency,
        by: 'user:x',
        record: record(currency),
      },
      {
        message: { id: `m-${currency}`, createdAt: new Date(0).toISOString() },
        processInTransaction: (_tx: unknown, work: () => unknown) => work(),
      } as never,
    );
    return (dispatch.mock.calls[0]?.[1] as { data: unknown }[] | undefined)?.[0]
      ?.data;
  };
  const read = { subject: INVOICE.subject, action: 'read' };
  const inEuros = { ...read, conditions: [{ key: 'inEuros' }] };

  it('sends the events of the records the client may read in euros only', async () => {
    holding(inEuros);
    expect(await sent('EUR')).toEqual(record('EUR'));
    expect(await sent('USD')).toBeUndefined();
  });

  it('sends a field its condition grants in euros only', async () => {
    holding({ ...read, conditions: [], fields: [] }, inEuros);
    expect(await sent('EUR')).toEqual(record('EUR'));
    expect(await sent('USD')).toEqual({ ...record('USD'), note: undefined });
  });
});
