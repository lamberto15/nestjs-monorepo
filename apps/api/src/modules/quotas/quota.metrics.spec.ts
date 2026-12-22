import { Logger } from '@nestjs/common';
import { QuotaMetrics } from './quota.metrics.js';
import { QuotaRegistration, type StockQuota } from './quota.js';

type Samples = { labels: { tenant: string }; value: number }[];

/** The storage gauge over `tenants`, whose bytes `count` tells: no database. */
function gauge(tenants: string[], count: (id: string) => Promise<number>) {
  const quota: StockQuota = {
    key: 'storageBytes',
    label: 'bytes',
    kind: 'stock',
    count: (_db, id) => count(id),
  };
  const gauges = new Map<string, () => Promise<Samples>>();
  const metrics = new QuotaMetrics(
    ...([
      {
        collect: (name: string, _: string, read: () => Promise<Samples>) =>
          gauges.set(name, read),
      },
      { getProviders: () => [{ instance: new QuotaRegistration([quota]) }] },
      {
        forEachTenant: async (
          _job: string,
          work: (tenant: { id: string; slug: string }) => Promise<void>,
          { tenantIds = tenants }: { tenantIds?: string[] } = {},
        ) => {
          for (const id of tenantIds) await work({ id, slug: id });
        },
      },
      { limitOf: async () => null },
      {
        activeTenantIds: async () => [...tenants],
        count: (of: StockQuota, id: string) => of.count({} as never, id),
      },
    ] as unknown as ConstructorParameters<typeof QuotaMetrics>),
  );
  metrics.onModuleInit();
  return gauges.get('tenant_storage_bytes')!;
}

/** What has begun goes as far as it can without waiting for a timer. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('QuotaMetrics', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => vi.useRealTimers());
  /** Past the time a reading is kept. */
  const later = () => vi.setSystemTime(Date.now() + 60_000);

  it('reports the last reading while a slow one goes on, one at a time', async () => {
    let slow: Promise<void> | undefined;
    const count = vi.fn(async () => {
      await slow;
      return slow ? 2 : 1;
    });
    const read = gauge(['a'], count);
    const last = [{ labels: { tenant: 'a' }, value: 1 }];
    expect(await read()).toEqual(last);

    let end!: () => void;
    slow = new Promise((resolve) => (end = resolve));
    for (let i = 0; i < 3; i++) {
      later();
      let told: Samples | undefined;
      void read().then((samples) => (told = samples));
      await settled();
      expect(told).toEqual(last);
    }
    expect(count).toHaveBeenCalledTimes(2);
    end();
    await settled();
    expect(await read()).toEqual([{ labels: { tenant: 'a' }, value: 2 }]);
  });

  it('reads 500 tenants at most at a time, in turn, and keeps what it read of the others', async () => {
    const tenants = Array.from({ length: 501 }, (_, i) => `t${i}`);
    const count = vi.fn(async (_id: string) => 1);
    const read = gauge(tenants, count);
    expect(await read()).toHaveLength(500);
    later();
    count.mockClear();
    await read();
    await settled();
    expect(count).toHaveBeenCalledTimes(500);
    // The one not read yet goes first.
    expect(count.mock.calls[0]).toEqual(['t500']);
    expect(await read()).toHaveLength(501);

    // One that was deactivated leaves.
    tenants.splice(0, 1);
    later();
    await read();
    await settled();
    expect((await read()).map(({ labels }) => labels.tenant)).toEqual(tenants);
  });

  it('reports nothing it could not read, and asks again at the next collection', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();
    let away = false;
    const read = gauge(['a'], async () => {
      if (away) throw new Error('database away');
      return 1;
    });
    await read();
    away = true;
    later();
    await read();
    await settled();
    await expect(read()).rejects.toThrow('database away');
    away = false;
    expect(await read()).toEqual([{ labels: { tenant: 'a' }, value: 1 }]);
    warn.mockRestore();
  });
});
