import type { AccessService } from '../../iam/access/access.service.js';
import {
  type ClientPrincipal,
  systemPrincipal,
  type UserPrincipal,
} from '../../iam/auth/principal.js';
import type { SettingsCatalog } from './settings.catalog.js';
import { SettingsPolicy } from './settings.policy.js';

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
const impersonated: UserPrincipal = {
  ...user,
  impersonator: { id: 'a1', email: 'admin@example.com' },
};
const client: ClientPrincipal = {
  kind: 'client',
  id: 'c1',
  name: 'Client',
  tenantId: 't1',
};
const system = systemPrincipal({ key: 'job', label: 'Job' });

/** The policy over an access service that answers every question with `allowed`. */
function policyAnswering(allowed: boolean) {
  const can = vi.fn(async () => allowed);
  return {
    policy: new SettingsPolicy(
      { can } as unknown as AccessService,
      {} as SettingsCatalog,
    ),
    can,
  };
}

describe('SettingsPolicy', () => {
  describe.each([
    ['read', 'read', 'Setting'],
    ['update', 'update', 'Setting'],
  ] as const)(
    '%s: a user holding %s on %s, never while impersonating',
    (ability, action, subject) => {
      it('allows a user holding the permission, asked for it', async () => {
        const { policy, can } = policyAnswering(true);
        expect(await policy[ability](user)).toBe(true);
        expect(can).toHaveBeenCalledWith(user, action, subject);
      });

      it('refuses a user without the permission', async () => {
        expect(await policyAnswering(false).policy[ability](user)).toBe(false);
      });

      it.each([
        ['a guest', null],
        ['an API client', client],
        ['the system', system],
        ['an impersonated user', impersonated],
      ] as const)(
        'refuses %s, whatever its permissions',
        async (_, principal) => {
          expect(await policyAnswering(true).policy[ability](principal)).toBe(
            false,
          );
        },
      );
    },
  );
});

describe('SettingsPolicy.write', () => {
  const own = (limitedToUnit = false) => {
    const can = vi.fn(async () => true);
    const access = { can, unitContext: async () => ({ limitedToUnit }) };
    const catalog = {
      find: () => ({ permission: { subject: 'Limit', action: 'set' } }),
    };
    return {
      policy: new SettingsPolicy(
        access as unknown as AccessService,
        catalog as unknown as SettingsCatalog,
      ),
      can,
    };
  };

  it("asks for the setting's permission, of users and API clients", async () => {
    for (const principal of [user, client]) {
      const { policy, can } = own();
      expect(await policy.write(principal, 'a.b')).toBe(true);
      expect(can).toHaveBeenCalledWith(principal, 'set', 'Limit');
    }
  });

  it('refuses a guest, an impersonated user, the system and a unit-limited client', async () => {
    for (const principal of [null, impersonated, system]) {
      expect(await own().policy.write(principal, 'a.b')).toBe(false);
    }
    expect(await own(true).policy.write(client, 'a.b')).toBe(false);
  });
});
