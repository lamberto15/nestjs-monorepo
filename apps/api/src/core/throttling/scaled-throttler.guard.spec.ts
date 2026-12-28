import { Controller, Get, Module, VERSION_NEUTRAL } from '@nestjs/common';
import { getStorageToken, Throttle } from '@nestjs/throttler';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { ReplyError } from 'ioredis';
import { bootModules } from '../../../test/boot.js';
import { ThrottlingModule } from './throttling.module.js';

@Controller({ path: 'probe', version: VERSION_NEUTRAL })
class ProbeController {
  @Get('plain')
  plain() {
    return { ok: true };
  }

  @Get('own')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  own() {
    return { ok: true };
  }
}

@Module({ imports: [ThrottlingModule], controllers: [ProbeController] })
class ProbeModule {}

describe('REDIS_AWAY=serve', () => {
  let app: NestNodeApplication;
  const increment = vi.fn();
  const counted = {
    totalHits: 1,
    timeToExpire: 60,
    isBlocked: false,
    timeToBlockExpire: 0,
  };
  const get = async (route: string) =>
    (await app.inject({ method: 'GET', url: `/probe/${route}` })).statusCode;

  beforeAll(async () => {
    vi.stubEnv('REDIS_AWAY', 'serve');
    vi.stubEnv('RATE_LIMIT_STORE', 'memory');
    app = await bootModules(ProbeModule);
    Object.assign(app.get<object>(getStorageToken()), { increment });
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  it('serves a route with no limit of its own uncounted, and asks again once a second', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    increment.mockRejectedValue(new Error('Command timed out'));
    expect([await get('plain'), await get('plain')]).toEqual([200, 200]);
    expect(increment).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1000);
    increment.mockResolvedValue(counted);
    expect([await get('plain'), await get('plain')]).toEqual([200, 200]);
    expect(increment).toHaveBeenCalledTimes(3);
  });

  it('refuses a route with a limit of its own', async () => {
    increment.mockRejectedValue(new Error('Connection is closed.'));
    expect(await get('own')).toBe(503);
  });

  it('refuses while Redis answers with an error, and past a limit', async () => {
    increment.mockRejectedValue(new ReplyError('OOM command not allowed'));
    expect(await get('plain')).toBe(503);
    increment.mockResolvedValue({ ...counted, isBlocked: true });
    expect(await get('plain')).toBe(429);
  });
});
