import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WebSocketGateway } from '@nestjs/websockets';
import { Redis } from 'ioredis';
import { appSetups, createHttpAdapter } from '../../core/http/http-setup.js';
import { closeRedis, REDIS } from '../../core/redis/redis.js';
import { REALTIME_NAMESPACE, setupRealtime } from './realtime.adapter.js';
import { Realtime } from './realtime.service.js';
import './realtime.module.js';

@WebSocketGateway({ namespace: REALTIME_NAMESPACE })
class Gateway {}

describe('RealtimeModule', () => {
  it('sets its socket adapter on the app main.ts starts', () => {
    expect(appSetups.get('realtime')).toBe(setupRealtime);
  });

  // socket.io drops the promise of each Redis command it sends, and Node.js
  // ends the process on a rejection nobody handles.
  it('leaves no rejection behind when the app closes with Redis gone', async () => {
    const lost: string[] = [];
    const onLost = (error: unknown) => lost.push(String(error));
    process.on('unhandledRejection', onLost);
    // A port nothing listens on.
    const free = createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address() as AddressInfo;
    free.close();
    const redis = new Redis({
      host: '127.0.0.1',
      port,
      // As the app's clients: commands wait for a reconnect.
      maxRetriesPerRequest: null,
    });
    redis.on('error', () => undefined);
    try {
      const module = await Test.createTestingModule({
        imports: [DiscoveryModule],
        providers: [{ provide: REDIS, useValue: redis }, Realtime, Gateway],
      }).compile();
      const app = module.createNestApplication(createHttpAdapter(), {
        logger: false,
      });
      setupRealtime(app);
      await app.init();

      app.get(Realtime).recheck(null);
      await app.close();
      const ended = once(redis, 'end');
      await closeRedis(redis);
      await ended;
      await setImmediate();
      expect(lost).toEqual([]);
    } finally {
      process.off('unhandledRejection', onLost);
    }
  });
});
