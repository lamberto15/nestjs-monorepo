import { AccessService, abilityOf } from '../../iam/access/access.service.js';
import { ExplanationService } from '../../iam/access/explanation.service.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import {
  NO_UNITS,
  type PermissionInput,
} from '../../iam/access/permissions.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { field } from '../fields/field.js';
import { defineRecord, recordTable } from './record.js';
import { recordPermissions } from './record.permissions.js';

const INVOICE = defineRecord({
  subject: 'ExplainedInvoice',
  path: 'explained-invoices',
  noun: 'invoice',
  table: 'test_explained_invoices',
  softDelete: false,
  unit: false,
  fields: { total: field.money(), note: field.string().optional() },
});
const invoices = recordTable(INVOICE);

/** A money field granted field by field: one name in permissions, two columns in conditions. */
describe('recordPermissions(), a money field', () => {
  const catalog = PermissionCatalog.of(
    recordPermissions(INVOICE, invoices, {
      fields: { total: {} },
      conditions: {
        inEuros: { where: () => [[invoices.totalCurrency, 'EUR']] },
      },
      actions: { read: ['mine', 'inEuros'] },
    }),
  );
  const read = { subject: INVOICE.subject, action: 'read' };
  const inEuros = { ...read, conditions: [{ key: 'inEuros' }] };
  const asker = { kind: 'user', id: 'asker' } as UserPrincipal;
  // The asker reads every invoice, its total in euros only; the member reads euro invoices.
  const holds: Record<string, PermissionInput[]> = {
    asker: [{ ...read, conditions: [], fields: [] }, inEuros],
    member: [inEuros],
  };
  const access = new AccessService(
    ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
      typeof AccessService
    >),
  );
  vi.spyOn(
    access as unknown as { load(p: UserPrincipal): unknown },
    'load',
  ).mockImplementation(async (p: UserPrincipal) => ({
    ability: abilityOf(catalog, p, holds[p.id]!, NO_UNITS),
  }));
  vi.spyOn(
    access as unknown as { loadAll(p: UserPrincipal): unknown },
    'loadAll',
  ).mockImplementation(async (p: UserPrincipal) => ({
    held: holds[p.id]!.map((permission) => ({
      permission,
      roleId: 'role',
      expiresAt: null,
    })),
    context: NO_UNITS,
  }));
  const explain = (currency: string) => {
    const explanations = new ExplanationService(
      ...([
        { rolesOfUser: async () => [] },
        access,
        catalog,
        { find: async () => ({ id: 'member', name: 'M', email: 'm@x' }) },
        {},
      ] as unknown as ConstructorParameters<typeof ExplanationService>),
    );
    (explanations as unknown as { finders: Map<string, unknown> }).finders.set(
      INVOICE.subject,
      {
        find: async () => ({
          id: 'i1',
          ownerId: 'user:someone',
          totalMinor: 1000n,
          totalCurrency: currency,
        }),
      },
    );
    return explanations.explain(asker, 'member', INVOICE.subject, 'i1');
  };
  const inEurosMatches = async (currency: string) =>
    (await explain(currency)).actions.find((a) => a.action === 'read')!
      .grants[0]!.conditions[0]!.matches;

  it('withholds what a condition on its columns answers from who may not read it there', async () => {
    expect(await inEurosMatches('USD')).toBeNull();
  });

  it('answers it to who may read it there', async () => {
    expect(await inEurosMatches('EUR')).toBe(true);
  });
});
