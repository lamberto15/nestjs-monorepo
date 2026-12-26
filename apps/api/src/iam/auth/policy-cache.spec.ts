import { EventEmitter } from 'node:events';
import { PolicyCache } from './policy-cache.js';

/** Two instances on one Redis, as a stub that delivers what is published at once. */
describe('PolicyCache', () => {
  const channel = new EventEmitter();
  const redis = {
    options: { keyPrefix: 'app:' },
    duplicate: () => ({
      on: (_: string, hear: (...args: string[]) => void) =>
        channel.on('message', hear),
      subscribe: () => Promise.resolve(),
    }),
    publish: vi.fn((name: string, message: string) =>
      Promise.resolve(channel.emit('message', name, message)),
    ),
  };
  let inTransaction = false;
  const instance = async () => {
    const cache = new PolicyCache(
      redis as never,
      { isTransactionActive: () => inTransaction } as never,
    );
    await cache.onModuleInit();
    return cache;
  };
  let cache: PolicyCache;
  let stored: Record<string, boolean>;
  const load = vi.fn((tenant: string) => Promise.resolve(stored[tenant]));
  const read = (from = cache, tenant = 't1') =>
    from.get('sso', tenant, () => load(tenant));

  beforeEach(async () => {
    channel.removeAllListeners();
    vi.clearAllMocks();
    vi.useFakeTimers();
    inTransaction = false;
    stored = { t1: false, t2: false };
    cache = await instance();
  });
  afterEach(() => vi.useRealTimers());

  it('loads once for readers at the same moment and for a minute after', async () => {
    await Promise.all([read(), read()]);
    await read();
    expect(load).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PolicyCache.MAX_AGE_MS);
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("applies a tenant's change on every instance, and keeps the other tenants' rules", async () => {
    const other = await instance();
    for (const from of [cache, other]) {
      await read(from);
      await read(from, 't2');
    }
    load.mockClear();
    stored.t1 = true;
    await cache.invalidate('t1');
    expect(await read()).toBe(true);
    expect(await read(other)).toBe(true);
    await read(cache, 't2');
    await read(other, 't2');
    expect(load.mock.calls).toEqual([['t1'], ['t1']]);
    // The platform's rule reaches everyone.
    await other.invalidate(null);
    await read(cache, 't2');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('never keeps what was read before a change that ended meanwhile', async () => {
    let answer!: (value: boolean) => void;
    load.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const early = read();
    stored.t1 = true;
    await cache.invalidate('t1');
    answer(false);
    expect(await early).toBe(false);
    expect(await read()).toBe(true);
  });

  it('reads the database in a transaction, and keeps nothing of it', async () => {
    await read();
    inTransaction = true;
    stored.t1 = true;
    expect(await read()).toBe(true);
    inTransaction = false;
    expect(await read()).toBe(false);
  });

  it('keeps no failure, and changes the rule here even when Redis is away', async () => {
    load.mockRejectedValueOnce(new Error('no database'));
    await expect(read()).rejects.toThrow('no database');
    expect(await read()).toBe(false);
    redis.publish.mockRejectedValueOnce(new Error('no Redis'));
    stored.t1 = true;
    await cache.invalidate('t1');
    expect(await read()).toBe(true);
  });
});
