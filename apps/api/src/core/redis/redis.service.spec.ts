import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RedisService } from './redis.service.js';

describe('RedisService at start', () => {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  afterEach(() => warn.mockClear());

  const started = async (info: () => Promise<string>) => {
    const redis = { on: vi.fn(), info: vi.fn(info) };
    new RedisService(redis as unknown as Redis).onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));
    expect(redis.info).toHaveBeenCalledWith('memory');
  };

  it('warns when Redis may evict keys', async () => {
    await started(async () => '# Memory\r\nmaxmemory_policy:allkeys-lru\r\n');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('allkeys-lru'));
  });

  it('says nothing with noeviction, or when INFO is refused', async () => {
    await started(async () => '# Memory\r\nmaxmemory_policy:noeviction\r\n');
    await started(() => Promise.reject(new Error('NOPERM')));
    expect(warn).not.toHaveBeenCalled();
  });
});
