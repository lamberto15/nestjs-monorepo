import { personalDataSection } from '../../../test/personal-data.js';
import { SsoAccountsRepository } from './sso-accounts.repository.js';
import { SsoPersonalData } from './sso.personal-data.js';
import { ssoConnections, ssoIdentities } from './sso.tables.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-personal-sso-${process.pid}-${Date.now()}`,
  });
});

/** The `sso-identities` section (sso.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection(
  'sso-identities',
  [SsoPersonalData, SsoAccountsRepository],
  {
    seed: async (c) => {
      await c.inTenant(async () => {
        const [connection] = await c.db
          .insert(ssoConnections)
          .values({ name: 'Okta', protocol: 'oidc' })
          .returning({ id: ssoConnections.id });
        const connectionId = connection!.id;
        await c.db.insert(ssoIdentities).values([
          { connectionId, subject: 'subject-a', userId: c.a.id },
          { connectionId, subject: 'subject-b', userId: c.b.id },
        ]);
      });
    },
    exported: async (c) => {
      expect(
        (await c.exported(c.a.id, 'sso-identities')).map((r) => r.subject),
      ).toEqual(['subject-a']);
    },
    erased: async (c) => {
      const rows = await c.inTenant(() => c.db.select().from(ssoIdentities));
      expect(rows.map((r) => r.subject)).toEqual(['subject-b']);
    },
  },
);
