import { AccessService, abilityOf } from '../../iam/access/access.service.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import { NO_UNITS } from '../../iam/access/permissions.js';
import type { Principal } from '../../iam/auth/principal.js';
import { field } from '../fields/field.js';
import { defineRecord, recordTable } from './record.js';
import { recordPermissions } from './record.permissions.js';
import { RecordPresenter } from './record.presenter.js';

const INVOICE = defineRecord({
  subject: 'PresentedInvoice',
  path: 'presented-invoices',
  noun: 'invoice',
  table: 'test_presented_invoices',
  softDelete: false,
  unit: false,
  fields: { total: field.money(), note: field.string().optional() },
});
const invoices = recordTable(INVOICE);

describe('RecordPresenter', () => {
  const catalog = PermissionCatalog.of(
    recordPermissions(INVOICE, invoices, {
      fields: { note: {} },
      conditions: {
        inEuros: { where: () => [[invoices.totalCurrency, 'EUR']] },
      },
      actions: { read: ['mine', 'inEuros'] },
    }),
  );
  const user = { kind: 'user', id: 'u1' } as Principal;

  it('reads a condition on a money column from the row, not from the view that reshaped it', async () => {
    const access = new AccessService(
      ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
        typeof AccessService
      >),
    );
    // Every invoice, and its note where it is in euros.
    const ability = abilityOf(
      catalog,
      user,
      [
        {
          subject: INVOICE.subject,
          action: 'read',
          conditions: [],
          fields: [],
        },
        {
          subject: INVOICE.subject,
          action: 'read',
          conditions: [{ key: 'inEuros' }],
        },
      ],
      NO_UNITS,
    );
    vi.spyOn(
      access as unknown as { load(): unknown },
      'load',
    ).mockResolvedValue({ ability });
    const presenter = new RecordPresenter(
      ...([
        { declaration: INVOICE },
        { of: () => ({ extensions: [] }) },
        access,
        {},
        {},
      ] as unknown as ConstructorParameters<typeof RecordPresenter>),
    );
    const row = (currency: string) => ({
      id: currency,
      ownerId: 'user:u2',
      totalMinor: 1000n,
      totalCurrency: currency,
      note: 'paid',
    });
    const [euros, dollars] = await presenter.many(user, [
      row('EUR'),
      row('USD'),
    ]);
    expect(euros).toMatchObject({
      total: { amount: '10.00', currency: 'EUR' },
      note: 'paid',
    });
    expect(dollars).toMatchObject({
      total: { amount: '10.00', currency: 'USD' },
    });
    expect(dollars).not.toHaveProperty('note');
  });
});
