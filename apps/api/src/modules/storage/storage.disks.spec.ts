import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { CLS_REQ, ClsService, ClsServiceManager } from 'nestjs-cls';
import { ProblemDetailsFilter } from '../../core/http/problem-details.filter.js';
import { TENANT_SCOPE, tenantScope } from '../../core/tenancy/tenant-scope.js';
import { LimitedS3Disk } from './storage.disks.js';

const A = '0199a000-0000-7000-8000-00000000000a';
const B = '0199a000-0000-7000-8000-00000000000b';

describe('LimitedS3Disk', () => {
  const disk = () =>
    new LimitedS3Disk({
      bucket: 'files',
      region: 'us-east-1',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
      fetch: async () => new Response(null, { headers: { etag: '"1"' } }),
    });

  /** Bodies that count themselves as open from their first read until `end()`. */
  function bodies() {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const open = { now: 0, most: 0 };
    const body = async function* () {
      open.most = Math.max(open.most, ++open.now);
      await ended;
      yield Buffer.from('a file');
      open.now--;
    };
    return { open, body, end };
  }

  const cls = new ClsService(new AsyncLocalStorage());
  beforeEach(() => {
    vi.spyOn(ClsServiceManager, 'getClsService').mockReturnValue(cls);
  });

  /** Runs `work` as a request does: of a tenant, or of none. */
  const inRequest = <T>(work: () => T, tenantId?: string) =>
    cls.run(() => {
      cls.set(CLS_REQ, {});
      if (tenantId) cls.set(TENANT_SCOPE, tenantScope(tenantId));
      return work();
    });

  it('reads five streams of requests at once, the next in their turn, and bytes at any time', async () => {
    const files = disk();
    const { open, body, end } = bodies();
    const puts = Array.from({ length: 12 }, (_, i) =>
      inRequest(() => files.put(`${i}`, body())),
    );
    await setImmediate();
    expect(open.now).toBe(5);
    await inRequest(() => files.put('bytes', Buffer.from('a thumbnail')));
    end();
    expect(await Promise.all(puts)).toHaveLength(12);
    expect(open.most).toBe(5);
  });

  it('answers 503 server_busy, to try again, to more than may wait', async () => {
    const files = disk();
    const { body, end } = bodies();
    const puts = Array.from({ length: 105 }, (_, i) =>
      inRequest(() => files.put(`${i}`, body())),
    );
    await expect(
      inRequest(() => files.put('one more', body())),
    ).rejects.toMatchObject({
      status: 503,
      response: { code: 'server_busy', retryAfter: 5 },
    });
    end();
    await Promise.all(puts);
  });

  it('keeps the slow senders of one tenant from another tenant, and from a job', async () => {
    vi.useFakeTimers();
    try {
      const files = disk();
      const slow = bodies();
      const puts = Array.from({ length: 3 }, (_, i) =>
        inRequest(() => files.put(`${i}`, slow.body()), A),
      );
      const fourth = inRequest(() => files.put('fourth', slow.body()), A);
      const refused = expect(fourth).rejects.toMatchObject({
        status: 503,
        response: { code: 'server_busy' },
      });
      const other = bodies();
      other.end();
      await inRequest(() => files.put('another', other.body()), B);
      // Its own requests wait, and give up; never a job's export.
      await cls.run(() => {
        cls.set(TENANT_SCOPE, tenantScope(A));
        return files.put('export', other.body());
      });
      expect(slow.open.now).toBe(3);
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
      slow.end();
      await Promise.all(puts);
      await inRequest(() => files.put('next', other.body()), A);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a store that fails', () => {
  const answerOf = async (fetch: () => Promise<Response>) => {
    const disk = new LimitedS3Disk({
      bucket: 'files',
      region: 'us-east-1',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
      fetch,
    });
    const error: unknown = await disk
      .put('a', Buffer.from('a file'))
      .catch((thrown: unknown) => thrown);
    return ProblemDetailsFilter.toHttp(error);
  };

  it('is a 503 to try again when it cannot be reached or is overloaded', async () => {
    const unreachable = () => Promise.reject(new TypeError('fetch failed'));
    const slowDown = async () =>
      new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 });
    for (const fetch of [unreachable, slowDown]) {
      const http = await answerOf(fetch);
      expect(http?.getStatus()).toBe(503);
      expect(http?.getResponse()).toMatchObject({
        code: 'storage_unavailable',
        retryAfter: 5,
      });
    }
  });

  it('stays a 500 when it refuses the credentials', async () => {
    const denied = async () =>
      new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
    expect(await answerOf(denied)).toBeUndefined();
  });
});
