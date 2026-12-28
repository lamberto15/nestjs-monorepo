import type { AccessService } from '../access/access.service.js';
import {
  type ClientPrincipal,
  systemPrincipal,
  type UserPrincipal,
} from '../auth/principal.js';
import { PersonalDataPolicy } from './personal-data.policy.js';

const user = { kind: 'user', id: 'u1', tenantId: 't1' } as UserPrincipal;
const client: ClientPrincipal = {
  kind: 'client',
  id: 'c1',
  name: 'Client',
  tenantId: 't1',
};

/** The policy over an access service that answers every question with `allowed`. */
function policyAnswering(allowed: boolean, limitedToUnit?: boolean) {
  const can = vi.fn(async () => allowed);
  const access = { can, unitContext: async () => ({ limitedToUnit }) };
  return {
    policy: new PersonalDataPolicy(access as unknown as AccessService),
    can,
  };
}

describe('PersonalDataPolicy', () => {
  it.each([
    ['a user', user],
    ['an API client', client],
  ])('allows %s holding the permission, and none without', async (_, who) => {
    const { policy, can } = policyAnswering(true);
    expect(await policy.eraseExternalSubjects(who)).toBe(true);
    expect(can).toHaveBeenCalledWith(who, 'eraseExternalSubjects', 'Access');
    expect(await policyAnswering(false).policy.eraseExternalSubjects(who)).toBe(
      false,
    );
  });

  it('refuses an API client limited to a unit, whatever its permissions', async () => {
    expect(
      await policyAnswering(true, true).policy.eraseExternalSubjects(client),
    ).toBe(false);
  });

  it.each([
    ['a guest', null],
    ['the system', systemPrincipal({ key: 'job', label: 'Job' })],
    [
      'an impersonated user',
      { ...user, impersonator: { id: 'a1', email: 'admin@example.com' } },
    ],
  ])('refuses %s, whatever its permissions', async (_, who) => {
    expect(await policyAnswering(true).policy.eraseExternalSubjects(who)).toBe(
      false,
    );
  });
});
