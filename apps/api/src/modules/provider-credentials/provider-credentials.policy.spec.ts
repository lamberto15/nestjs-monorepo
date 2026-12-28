import type { AccessService } from '../../iam/access/access.service.js';
import {
  type ClientPrincipal,
  systemPrincipal,
  type UserPrincipal,
} from '../../iam/auth/principal.js';
import { ProviderCredentialPolicy } from './provider-credentials.policy.js';

const user: UserPrincipal = {
  kind: 'user',
  id: 'u1',
  email: 'member@example.com',
  name: 'Member',
  emailVerified: true,
  locale: null,
  timezone: null,
  tenantId: 't1',
};
const client: ClientPrincipal = {
  kind: 'client',
  id: 'c1',
  name: 'Client',
  tenantId: 't1',
};

describe.each(['read', 'update'] as const)(
  'ProviderCredentialPolicy.%s',
  (ability) => {
    const policy = (allowed: boolean) => {
      const can = vi.fn(async () => allowed);
      return {
        can,
        ask: new ProviderCredentialPolicy({ can } as unknown as AccessService),
      };
    };

    it('asks the permission of its own', async () => {
      const { ask, can } = policy(true);
      expect(await ask[ability](user)).toBe(true);
      expect(can).toHaveBeenCalledWith(user, ability, 'ProviderCredential');
      expect(await policy(false).ask[ability](user)).toBe(false);
    });

    it.each([
      ['a guest', null],
      ['an API client', client],
      ['the system', systemPrincipal({ key: 'job', label: 'Job' })],
      [
        'someone acting as another person',
        { ...user, impersonator: { id: 'a1', email: 'admin@example.com' } },
      ],
    ])('refuses %s whatever their permissions', async (_who, principal) => {
      expect(await policy(true).ask[ability](principal)).toBe(false);
    });
  },
);
