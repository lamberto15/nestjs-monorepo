import { once } from 'node:events';
import { type AddressInfo, connect, createServer } from 'node:net';
import { Controller, Get, Module, Post, VERSION_NEUTRAL } from '@nestjs/common';
import { getStorageToken, SkipThrottle, Throttle } from '@nestjs/throttler';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { bootModules } from '../../../test/boot.js';
import { ThrottlingModule } from './throttling.module.js';

// Read when the module loads: before the imports run.
vi.hoisted(() => {
  process.env.RATE_LIMIT_MULTIPLIER = '2';
  process.env.REDIS_PREFIX = `test-throttling-${process.pid}`;
});

@Controller({ path: 'probe', version: VERSION_NEUTRAL })
class ProbeController {
  @Get('limited')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  limited() {
    return { ok: true };
  }

  @Post('other')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  other() {
    return { ok: true };
  }

  @Get('skipped')
  @SkipThrottle()
  skipped() {
    return { ok: true };
  }
}

@Module({ imports: [ThrottlingModule], controllers: [ProbeController] })
class ProbeModule {}

describe('throttling (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(ProbeModule);
  });
  afterAll(async () => {
    await app.close();
    delete process.env.RATE_LIMIT_MULTIPLIER;
    delete process.env.REDIS_PREFIX;
  });

  it("raises a route's limit by RATE_LIMIT_MULTIPLIER and answers 429 problem details past it", async () => {
    for (let hit = 0; hit < 6; hit++) {
      const response = await app.inject({
        method: 'GET',
        url: '/probe/limited',
      });
      expect(response.statusCode).toBe(200);
    }
    const limited = await app.inject({ method: 'GET', url: '/probe/limited' });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['content-type']).toContain(
      'application/problem+json',
    );
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.json()).toMatchObject({
      status: 429,
      code: 'rate_limited',
      instance: '/probe/limited',
    });
  });

  it('counts each route on its own', async () => {
    const response = await app.inject({ method: 'POST', url: '/probe/other' });
    expect(response.statusCode).toBe(201);
  });

  it('never limits a route marked @SkipThrottle()', async () => {
    for (let hit = 0; hit < 10; hit++) {
      const response = await app.inject({
        method: 'GET',
        url: '/probe/skipped',
      });
      expect(response.statusCode).toBe(200);
    }
  });

  it('answers as before the requests it still takes while it shuts down', async () => {
    const draining = await bootModules(ProbeModule);
    const answers: number[] = [];
    // As the drain (core/health): after every onModuleDestroy, before the server closes.
    Object.assign(draining.get(ProbeController), {
      beforeApplicationShutdown: async () => {
        const { statusCode } = await draining.inject({
          method: 'POST',
          url: '/probe/other',
        });
        answers.push(statusCode);
      },
    });
    await draining.close();
    expect(answers).toEqual([201]);
  });

  it('counts the first request of an app that just started, however slow Redis is', async () => {
    const url = process.env.REDIS_URL;
    const redis = new URL(url ?? '');
    const slow = createServer((client) => {
      const server = connect(Number(redis.port || 6379), redis.hostname);
      for (const socket of [client, server]) socket.on('error', () => {});
      setTimeout(() => client.pipe(server).pipe(client), 300);
    }).listen(0, '127.0.0.1');
    await once(slow, 'listening');
    const { port } = slow.address() as AddressInfo;
    process.env.REDIS_URL = `redis://127.0.0.1:${port}${redis.pathname}`;
    const started = await bootModules(ProbeModule).finally(() => {
      process.env.REDIS_URL = url;
    });
    const { statusCode } = await started.inject({
      method: 'POST',
      url: '/probe/other',
    });
    await started.close();
    slow.close();
    expect(statusCode).toBe(201);
  });

  it('answers 503 at once while Redis is unreachable, and closes its connection', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, 'close');
    const url = process.env.REDIS_URL;
    process.env.REDIS_URL = `redis://127.0.0.1:${port}/0`;
    const down = await bootModules(ProbeModule).finally(() => {
      process.env.REDIS_URL = url;
    });
    const storage = down.get<{ redis: { status: string } }>(getStorageToken());
    try {
      const started = Date.now();
      const response = await down.inject({
        method: 'GET',
        url: '/probe/limited',
      });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe('2');
      expect(response.json()).toMatchObject({ code: 'rate_limit_unavailable' });
      const skipped = await down.inject({
        method: 'GET',
        url: '/probe/skipped',
      });
      expect(skipped.statusCode).toBe(200);
    } finally {
      await down.close();
    }
    await vi.waitFor(() => expect(storage.redis.status).toBe('end'));
  });
});
