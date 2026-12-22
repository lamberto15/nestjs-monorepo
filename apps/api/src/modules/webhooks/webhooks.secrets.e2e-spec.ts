import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { WebhookEndpoints, WebhooksModule } from '@nestjs/webhooks';
import { eq } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { webhookModules } from '../../../test/webhooks.js';
import type { Database } from '../../core/database/database.js';
import { storeEndpoints } from './webhook-store.view.js';
import { WebhooksRepository } from './webhooks.repository.js';
import { WebhookEndpointSecrets } from './webhooks.secrets.js';

const keys = vi.hoisted(() => {
  const [fresh, old, lost] = ['fresh', 'old', 'lost'].map((name) =>
    Buffer.from(name.repeat(12)).toString('base64'),
  ) as [string, string, string];
  Object.assign(process.env, {
    SCHEDULER: 'off',
    OUTBOX_RELAY: 'off',
    WEBHOOKS_WORKER: 'off',
    DATA_ENCRYPTION_KEYS: `${fresh},${old}`,
    REDIS_PREFIX: `test-webhook-secrets-${process.pid}-${Date.now()}`,
  });
  return { old, lost };
});

type Secrets = (typeof storeEndpoints.$inferSelect)['secrets'];
type Codec = ConstructorParameters<typeof WebhookEndpoints>[1]['secrets'];

/** The package's own codec, with `key` alone: how it stored a secret back then. */
const codecOf = async (key: string): Promise<Codec> =>
  (
    await Test.createTestingModule({
      imports: [WebhooksModule.forRoot({ encryption: { keys: [key] } })],
    }).compile()
  ).get(WebhookEndpoints)['config'].secrets;

describe('webhook endpoint secrets in a key rotation (e2e)', () => {
  let app: NestNodeApplication;
  let old: Codec;
  let lost: Codec;
  const db = () => app.get<Database>(getDrizzleToken());
  const HOUR = 3_600_000;

  beforeAll(async () => {
    app = await bootModules(...webhookModules());
    [old, lost] = [await codecOf(keys.old), await codecOf(keys.lost)];
  });
  afterAll(() => app?.close());

  /** An endpoint whose stored secrets are what `stored` makes of its id. */
  const endpoint = async (stored: (id: string) => Secrets) => {
    const { id } = await app
      .get(WebhookEndpoints)
      .create({ url: 'https://hooks.example.com/x', eventTypes: ['*'] });
    await db()
      .update(storeEndpoints)
      .set({ secrets: stored(id) })
      .where(eq(storeEndpoints.id, id));
    return id;
  };
  const storedOf = async (id: string) => {
    const [row] = await db()
      .select({ secrets: storeEndpoints.secrets })
      .from(storeEndpoints)
      .where(eq(storeEndpoints.id, id));
    return row!.secrets;
  };
  const secretOf = (id: string) => app.get(WebhookEndpoints).getSecret(id);

  it('moves each secret still signing to the current key, and leaves one that does not open', async () => {
    const secrets = app.get(WebhookEndpointSecrets);
    const now = Date.now();
    // Both secrets of an overlap sign until the older one expires.
    const overlap = await endpoint((id) => [
      { secret: old.seal(id, 'whsec_two'), createdAt: 2, expiresAt: null },
      {
        secret: old.seal(id, 'whsec_one'),
        createdAt: 1,
        expiresAt: now + HOUR,
      },
    ]);
    const clear = await endpoint(() => [
      { secret: 'whsec_clear', createdAt: 1, expiresAt: null },
    ]);
    const expired = await endpoint((id) => [
      { secret: old.seal(id, 'whsec_now'), createdAt: 2, expiresAt: null },
      {
        secret: lost.seal(id, 'whsec_past'),
        createdAt: 1,
        expiresAt: now - HOUR,
      },
    ]);
    const unopened = await endpoint((id) => [
      { secret: lost.seal(id, 'whsec_lost'), createdAt: 1, expiresAt: null },
    ]);
    const before = await storedOf(unopened);

    expect(await secrets.count()).toEqual({ stale: 3, clear: 1 });
    expect(await secrets.reseal()).toEqual({ rewritten: 3, failed: 1 });
    // The one that did not open still keeps an old key needed.
    expect(await secrets.count()).toEqual({ stale: 1, clear: 0 });

    expect(await storedOf(overlap)).toMatchObject([
      { createdAt: 2, expiresAt: null },
      { createdAt: 1, expiresAt: now + HOUR },
    ]);
    const current: Codec = app.get(WebhookEndpoints)['config'].secrets;
    expect(
      (await storedOf(overlap)).map(({ secret }) =>
        current.open(overlap, secret),
      ),
    ).toEqual(['whsec_two', 'whsec_one']);
    expect(await secretOf(clear)).toBe('whsec_clear');
    expect(await storedOf(expired)).toHaveLength(1);
    expect(await secretOf(expired)).toBe('whsec_now');
    expect(await storedOf(unopened)).toEqual(before);
  });

  it('never undoes a rotation of the secret made at the same moment', async () => {
    const id = await endpoint((own) => [
      { secret: old.seal(own, 'whsec_before'), createdAt: 1, expiresAt: null },
    ]);
    const repository = app.get(WebhooksRepository);
    const read = repository.endpointsNotUnder.bind(repository);
    let rotated = '';
    vi.spyOn(repository, 'endpointsNotUnder').mockImplementationOnce((async (
      ...args: Parameters<typeof read>
    ) => {
      const page = await read(...args);
      rotated = await app.get(WebhookEndpoints).rotateSecret(id);
      return page;
    }) as never);

    await app.get(WebhookEndpointSecrets).reseal();
    expect(rotated).not.toBe('');
    expect(await secretOf(id)).toBe(rotated);
  });
});
