import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { OutboxRelay } from '@nestjs/outbox';
import type { Redis } from 'ioredis';
import { queuesConfig } from '../queues/queues.config.js';
import { closeRedis, REDIS } from '../redis/redis.js';
import { outboxConfig, relaysOutbox } from './outbox.config.js';

/** What is stored within this long of the first is announced once. */
const GATHER_MS = 10;
/** The processes together call once in this time at most: the claims of all workers wait for one another. */
const CALLED_MS = 15;
/** Between a call and its claim: longer than CALLED_MS, so what was stored while no second call was made is there to claim. */
const BETWEEN_MS = 20;
/** The batches a worker delivers side by side on a call; the relay's own loop goes on beside them. */
const BATCHES = 4;

/**
 * Tells the workers that something was stored in the outbox. Custom: the
 * package's `notify()` wakes the relay of its own process only, and events
 * are stored by the API, so each one waited for the worker's next look, up
 * to a second, and then for the slowest of the batch it was at. A call over
 * Redis takes a millisecond, and starts a batch beside the one at work (the
 * claim keeps a key's order across batches) in one worker, the first to take
 * the call: with all of them answering, 17 claims waited for the one at work
 * (six workers, load test of 2026-12-28). Lost, or Redis away: the relay's
 * look every second finds the event, as before.
 */
@Injectable()
export class OutboxWake implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('OutboxWake');
  private readonly channel: string;
  private subscriber?: Redis;
  private announcing = false;
  private batches = 0;

  constructor(
    private readonly relay: OutboxRelay,
    @Inject(outboxConfig.KEY)
    private readonly outbox: ConfigType<typeof outboxConfig>,
    @Inject(queuesConfig.KEY)
    private readonly queues: ConfigType<typeof queuesConfig>,
    @Optional() @Inject(REDIS) private readonly redis?: Redis,
  ) {
    this.channel = `${redis?.options.keyPrefix ?? ''}outbox:wake`;
  }

  /** Call it after the commit. Never throws, never waited for. */
  announce() {
    const { redis } = this;
    if (!redis) return this.relay.notify();
    if (this.announcing) return;
    this.announcing = true;
    setTimeout(() => {
      this.announcing = false; // first: what commits from here on needs a call of its own
      // No queue of calls for its return; this process may relay itself.
      if (redis.status !== 'ready') return this.relay.notify();
      void this.tell(redis).catch(() => undefined);
    }, GATHER_MS).unref();
  }

  private async tell(redis: Redis) {
    if (await redis.set('outbox:called', '', 'PX', CALLED_MS, 'NX')) {
      await redis.publish(this.channel, randomUUID());
    }
  }

  async onApplicationBootstrap() {
    if (!this.redis || !relaysOutbox(this.outbox, this.queues)) return;
    this.subscriber = this.redis.duplicate();
    this.subscriber.on('error', () => undefined); // RedisService logs the shared connection's
    this.subscriber.on('message', (_channel, call: string) => {
      void this.answer(this.redis!, call).catch(() => undefined);
    });
    void this.subscriber.subscribe(this.channel).catch(() => undefined);
  }

  async onModuleDestroy() {
    if (this.subscriber) await closeRedis(this.subscriber);
  }

  /** A worker with all its batches at work leaves the call to the others; its next finished batch calls again. */
  private async answer(redis: Redis, call: string) {
    if (this.batches === BATCHES) return;
    if (!(await redis.set(`outbox:call:${call}`, '', 'PX', 1000, 'NX'))) return;
    this.batches++; // from here: another call may come before the timer
    setTimeout(() => {
      this.deliver().catch((error: unknown) =>
        this.logger.error(`Outbox batch failed: ${String(error)}`),
      );
    }, BETWEEN_MS).unref();
  }

  /** One batch, and another call if it delivered: the next event of a key waited for it, and nobody calls for it again. */
  private async deliver() {
    try {
      const { published } = await this.relay.runOnce();
      if (published > 0 && this.relay.running) this.announce();
    } finally {
      this.batches--;
    }
  }
}
