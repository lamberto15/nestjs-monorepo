import { databaseErrorKind } from '../database/database-errors.js';
import { TenantShare } from './tenant-share.js';

describe('TenantShare', () => {
  it('lets a tenant hold its share, then the next in order, and never keeps another waiting', async () => {
    const share = new TenantShare(2, 1_000);
    const order: string[] = [];
    const taken = await Promise.all([share.take('a'), share.take('a')]);
    const waiting = ['third', 'fourth'].map((name) =>
      share.take('a').then((end) => {
        order.push(name);
        return end;
      }),
    );
    (await share.take('b'))();
    expect(order).toEqual([]);
    taken[0]!();
    (await waiting[0]!)();
    (await waiting[1]!)();
    expect(order).toEqual(['third', 'fourth']);
    taken[1]!();
  });

  it('gives up after the timeout as the pool does, and leaves the line', async () => {
    const share = new TenantShare(1, 20);
    const end = await share.take('a');
    const error = await share.take('a').catch((e: unknown) => e);
    expect(databaseErrorKind(error)).toBe('pool_exhausted');
    // The place goes to whoever comes next, not to the one that left.
    end();
    (await share.take('a'))();
  });
});
