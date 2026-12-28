import type { TransactionHost } from '@nestjs-cls/transactional';
import type { ClsService } from 'nestjs-cls';
import type { EncryptionService } from '../../core/encryption/encryption.service.js';
import type { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { credentialKind } from './credential-provider.js';
import type { CredentialProviders } from './credential-providers.js';
import { ProviderCredentials } from './provider-credentials.js';
import type { ProviderCredentialsRepository } from './provider-credentials.repository.js';
import { sealedText } from './sealed-fields.js';

interface Speech {
  key: string;
}
const SPEECH = credentialKind<Speech>('speech');
const SECRET = 'speech-key-0123456789';

const row = (id: string, changes: object = {}) => ({
  id,
  kind: 'speech',
  provider: 'own',
  fields: {},
  sealedFields: sealedText(id, { apiKey: SECRET }),
  lastUsedAt: null as Date | null,
  lastError: null as string | null,
  ...changes,
});

/** The resolver over the defaults of two tenants: `defaults` by `<tenant>/<unit or ->`. */
function resolver(
  defaults: Record<string, ReturnType<typeof row>>,
  {
    byId = {},
    inTransaction = false,
  }: {
    byId?: Record<string, ReturnType<typeof row>>;
    inTransaction?: boolean;
  } = {},
) {
  let tenant = 'tenant';
  const recordResult = vi.fn(async () => undefined);
  const repository = {
    findById: async (id: string) => byId[id],
    defaultFor: async (_kind: string, unitId: string | null) =>
      (unitId ? defaults[`${tenant}/${unitId}`] : undefined) ??
      defaults[`${tenant}/-`],
    tenantIdBySlug: async () => 'operators',
    recordResult,
  };
  const tenancy = {
    tenantId: () => tenant,
    run: async (id: string, work: () => Promise<unknown>) => {
      const outer = tenant;
      tenant = id;
      try {
        return await work();
      } finally {
        tenant = outer;
      }
    },
  };
  const credentials = new ProviderCredentials(
    repository as unknown as ProviderCredentialsRepository,
    {
      find: (_kind: string, provider: string) =>
        provider === 'own'
          ? {
              adapter: {
                connect: ({ apiKey }: { apiKey: string }) => ({ key: apiKey }),
              },
            }
          : undefined,
    } as unknown as CredentialProviders,
    {
      decrypt: (_column: unknown, text: string) => text,
    } as unknown as EncryptionService,
    tenancy as unknown as Tenancy,
    { isActive: () => true } as ClsService,
    { isTransactionActive: () => inTransaction } as TransactionHost<any>,
    { mode: 'multi' },
    { operatorTenant: 'operators' },
  );
  return { credentials, recordResult };
}

describe('ProviderCredentials.resolve', () => {
  const all = {
    'tenant/unit-1': row('unit'),
    'tenant/-': row('tenant'),
    'operators/-': row('platform'),
  };

  it("takes the record's choice, then its unit's, the tenant's and the platform's", async () => {
    const chosen = { byId: { chosen: row('chosen') } };
    const pick = async (
      defaults: Parameters<typeof resolver>[0],
      choice?: object,
    ) =>
      (await resolver(defaults, chosen).credentials.resolve(SPEECH, choice))
        ?.id;
    expect(await pick(all, { credentialId: 'chosen', unitId: 'unit-1' })).toBe(
      'chosen',
    );
    expect(await pick(all, { unitId: 'unit-1' })).toBe('unit');
    expect(await pick(all, { unitId: 'unit-2' })).toBe('tenant');
    expect(await pick(all)).toBe('tenant');
    expect(await pick({ 'operators/-': row('platform') })).toBe('platform');
    expect(await pick({})).toBeUndefined();
  });

  it('refuses a choice that is gone or of another kind, instead of the next in line', async () => {
    const { credentials } = resolver(all, {
      byId: { mail: row('mail', { kind: 'mail' }) },
    });
    for (const credentialId of ['gone', 'mail']) {
      await expect(
        credentials.resolve(SPEECH, { credentialId }),
      ).rejects.toThrow('No speech credential');
    }
  });

  it("gives the platform's own whatever the tenant set", async () => {
    const account = await resolver(all).credentials.platform(SPEECH);
    expect(account).toMatchObject({ id: 'platform', tenantId: 'operators' });
  });
});

describe('a credential in use', () => {
  const use = async (
    current: ReturnType<typeof row>,
    work: (speech: Speech) => Promise<unknown>,
    options: { inTransaction?: boolean } = {},
  ) => {
    const { credentials, recordResult } = resolver(
      { 'tenant/-': current, 'operators/-': row('platform') },
      options,
    );
    const account = (await credentials.resolve(SPEECH))!;
    return { recordResult, result: account.run(work) };
  };

  it('opens for the work, and is written as used once a minute', async () => {
    const first = await use(row('a'), async ({ key }) => key);
    expect(await first.result).toBe(SECRET);
    expect(first.recordResult).toHaveBeenCalledWith('a', null, true);
    const again = await use(
      row('a', { lastUsedAt: new Date() }),
      async () => 1,
    );
    await again.result;
    expect(again.recordResult).not.toHaveBeenCalled();
  });

  it('keeps why it failed, without its secret, and throws the error itself: nothing else is tried', async () => {
    const work = vi.fn(async ({ key }: Speech) => {
      throw new Error(`401 for ${key}`);
    });
    const { result, recordResult } = await use(row('a'), work);
    await expect(result).rejects.toThrow('401');
    expect(work).toHaveBeenCalledTimes(1);
    expect(recordResult).toHaveBeenCalledExactlyOnceWith(
      'a',
      '401 for [REDACTED]',
      true,
    );
  });

  it('forgets the failure once it works', async () => {
    const { result, recordResult } = await use(
      row('a', { lastUsedAt: new Date(), lastError: '401' }),
      async () => 1,
    );
    await result;
    expect(recordResult).toHaveBeenCalledWith('a', null, true);
  });

  it('is not used inside a transaction', async () => {
    const { result, recordResult } = await use(row('a'), async () => 1, {
      inTransaction: true,
    });
    await expect(result).rejects.toThrow('outside a transaction');
    expect(recordResult).not.toHaveBeenCalled();
  });

  it('fails when its secrets are another row’s, or its provider is gone', async () => {
    const swapped = await use(
      row('a', { sealedFields: sealedText('b', { apiKey: SECRET }) }),
      async () => 1,
    );
    await expect(swapped.result).rejects.toThrow('another row');
    const gone = await use(row('a', { provider: 'gone' }), async () => 1);
    await expect(gone.result).rejects.toThrow('no longer declared');
  });
});
