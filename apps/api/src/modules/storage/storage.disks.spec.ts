import { setImmediate } from 'node:timers/promises';
import { LimitedS3Disk } from './storage.disks.js';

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

  it('reads five streams at once, the next in their turn, and bytes at any time', async () => {
    const files = disk();
    const { open, body, end } = bodies();
    const puts = Array.from({ length: 12 }, (_, i) =>
      files.put(`${i}`, body()),
    );
    await setImmediate();
    expect(open.now).toBe(5);
    await files.put('bytes', Buffer.from('a thumbnail'));
    end();
    expect(await Promise.all(puts)).toHaveLength(12);
    expect(open.most).toBe(5);
  });

  it('answers 503 server_busy, to try again, to more than may wait', async () => {
    const files = disk();
    const { body, end } = bodies();
    const puts = Array.from({ length: 105 }, (_, i) =>
      files.put(`${i}`, body()),
    );
    await expect(files.put('one more', body())).rejects.toMatchObject({
      status: 503,
      response: { code: 'server_busy', retryAfter: 5 },
    });
    end();
    await Promise.all(puts);
  });
});
