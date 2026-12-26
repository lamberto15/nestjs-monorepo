import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { closeRedis, REDIS, redisResponds } from './redis.js';

/** What the rest of the app asks of the shared connection: is it answering, and closing it last. */
@Injectable()
export class RedisService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('Redis');

  constructor(@Inject(REDIS) private readonly redis: Redis) {
    // Without a listener, ioredis logs every failed attempt as an unhandled error event.
    redis.on('error', (error: Error) =>
      this.logger.warn(`Redis: ${error.message}`),
    );
  }

  /** Whether Redis answers a PING within `timeoutMs` (false, never a throw): for the readiness check. */
  ping(timeoutMs = 2000) {
    return redisResponds(this.redis, timeoutMs);
  }

  /**
   * Warns when Redis may evict keys under memory pressure: BullMQ's jobs, its
   * deduplication ids and the rate-limit counters would vanish with no error
   * (docs/deployment.md). INFO, as a managed Redis often refuses CONFIG; not
   * awaited, so the start never waits for Redis, and silent when refused.
   */
  onApplicationBootstrap() {
    this.redis.info('memory').then(
      (info) => {
        const policy = /^maxmemory_policy:(\S+)/m.exec(info)?.[1];
        if (policy && policy !== 'noeviction') {
          this.logger.warn(
            `maxmemory-policy is ${policy}: set noeviction, or queued jobs and rate limits can be evicted.`,
          );
        }
      },
      () => undefined,
    );
  }

  /** After everything that uses the connection has stopped. */
  async onApplicationShutdown() {
    await closeRedis(this.redis);
  }
}
