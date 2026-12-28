import { PostgresOutboxStore } from '@nestjs/outbox/postgres';
import { OneClaimStore } from './outbox.store.js';

describe('OneClaimStore', () => {
  afterEach(() => vi.restoreAllMocks());

  it('claims once at a time, and goes on after a claim that failed', async () => {
    let running = 0;
    let most = 0;
    const claim = vi
      .spyOn(PostgresOutboxStore.prototype, 'claim')
      .mockImplementation(async ({ owner }) => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setImmediate(resolve));
        running--;
        if (owner === 'first') throw new Error('The database is away');
        return [];
      });
    const store = Object.create(OneClaimStore.prototype) as OneClaimStore;
    Object.assign(store, { last: Promise.resolve() });
    const ask = (owner: string) =>
      store.claim({ owner, now: 0, leaseMs: 1, limit: 1 });

    const claims = await Promise.allSettled(['first', 'b', 'c'].map(ask));

    expect(claims.map(({ status }) => status)).toEqual([
      'rejected',
      'fulfilled',
      'fulfilled',
    ]);
    expect(claim.mock.calls.map(([{ owner }]) => owner)).toEqual([
      'first',
      'b',
      'c',
    ]);
    expect(most).toBe(1);
  });
});
