import { setTimeout } from 'node:timers/promises';
import { Transactional } from '@nestjs-cls/transactional';
import { Injectable, Module } from '@nestjs/common';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { bootModules } from '../../../test/boot.js';
import { DatabaseModule } from '../database/database.module.js';
import { SharedLocksModule } from '../locks/locks.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { defineEvent, Events, OnDomainEvent } from './events.js';
import { SharedOutboxModule } from './outbox.module.js';

const RANG = defineEvent<{ at: number; takes: number }>('test-bell.rang');
/** How long each event took to its subscriber. */
const waits: number[] = [];

@Injectable()
class Bell {
  constructor(private readonly events: Events) {}

  @Transactional()
  async ring(takes = 0, key?: string) {
    await this.events.publish(RANG, { at: Date.now(), takes }, { key });
  }

  @OnDomainEvent(RANG, { consumer: 'e2e-bell' })
  async heard({ at, takes }: { at: number; takes: number }) {
    if (takes) await setTimeout(takes);
    else waits.push(Date.now() - at);
  }
}

@Module({ providers: [Bell], exports: [Bell] })
class BellModule {}

const boot = (relay: 'on' | 'off') => {
  process.env.OUTBOX_RELAY = relay;
  return bootModules(
    DatabaseModule,
    TenancyModule,
    SharedLocksModule,
    RedisModule,
    SharedOutboxModule,
    BellModule,
  );
};

describe('an event stored by another process (e2e)', () => {
  let worker: NestNodeApplication;
  let api: NestNodeApplication;

  beforeAll(async () => {
    process.env.SCHEDULER = 'off';
    // The files run side by side: another's event would call this worker, or its worker take this call.
    process.env.REDIS_PREFIX = `outbox-wake-${process.pid}-${Date.now()}`;
    worker = await boot('on');
    api = await boot('off');
    await setTimeout(500); // the worker is on the channel by then
  });
  afterAll(async () => {
    await api.close();
    await worker.close();
    delete process.env.OUTBOX_RELAY;
    delete process.env.SCHEDULER;
    delete process.env.REDIS_PREFIX;
  });

  /** The middle wait of eight events, one after the other. */
  const wait = async () => {
    waits.length = 0;
    for (let i = 1; i <= 8; i++) {
      await api.get(Bell).ring();
      await vi.waitFor(() => expect(waits).toHaveLength(i), {
        timeout: 5000,
        interval: 10,
      });
    }
    return waits.sort((a, b) => a - b)[4];
  };

  // By the worker's look every second: about half a second.
  it('is delivered at once', async () => {
    expect(await wait()).toBeLessThan(200);
  });

  it('is delivered at once while a slow one holds the batch', async () => {
    await api.get(Bell).ring(3000);
    await setTimeout(1100);
    expect(await wait()).toBeLessThan(200);
  });

  it('is delivered as soon as the one before it with its key is', async () => {
    waits.length = 0;
    for (let i = 1; i <= 6; i++) {
      await api.get(Bell).ring(300, `call-${i}`);
      await setTimeout(100);
      await api.get(Bell).ring(0, `call-${i}`);
      await vi.waitFor(() => expect(waits).toHaveLength(i), {
        timeout: 5000,
        interval: 10,
      });
    }
    // Some 200 ms for the one before it; by the look every second, more in half of them.
    expect(waits.sort((a, b) => a - b)[4]).toBeLessThan(400);
  });

  // Last: closing the second worker ends the pool that @Transactional() uses here.
  it('is claimed by one worker, not by each', async () => {
    const second = await boot('on');
    try {
      await setTimeout(500);
      const claims = [worker, second].map((app) =>
        vi.spyOn(app.get(OutboxRelay), 'runOnce'),
      );
      const counts: number[] = [];
      for (let i = 0; i < 5; i++) {
        waits.length = 0;
        for (const claim of claims) claim.mockClear();
        await api.get(Bell).ring();
        await vi.waitFor(() => expect(waits).toHaveLength(1));
        await setTimeout(200);
        counts.push(claims.flatMap((claim) => claim.mock.calls).length);
      }
      // The event's, and the one after it for what waited behind it. A
      // worker's look every second falls in some of the five, never in all.
      expect(Math.min(...counts)).toBe(2);
      vi.restoreAllMocks();
    } finally {
      await second.close();
    }
  });
});
