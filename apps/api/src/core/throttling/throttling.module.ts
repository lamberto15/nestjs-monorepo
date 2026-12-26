import { once } from 'node:events';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import {
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import {
  InjectThrottlerStorage,
  minutes,
  ThrottlerModule,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { Redis } from 'ioredis';
import { redisConfig } from '../redis/redis.config.js';
import { closeRedis, producerRedisOptions } from '../redis/redis.js';
import {
  ScaledThrottlerGuard,
  TOO_MANY_REQUESTS,
} from './scaled-throttler.guard.js';
import { throttlingConfig } from './throttling.config.js';

/**
 * Rate limiting (@nestjs/throttler) on every route: RATE_LIMIT_PER_IP
 * (1200) requests a minute per IP (the address the HTTP adapter resolved behind the trusted proxies),
 * counted in Redis so the limit holds across instances. A route tightens it
 * with `@Throttle({ default: { limit, ttl } })` and skips it with
 * `@SkipThrottle()` (health does). Over the limit: 429 `rate_limited` with
 * Retry-After, as problem details (the ThrottlerException goes through
 * ProblemDetailsFilter). Every limit is multiplied by RATE_LIMIT_MULTIPLIER.
 * Redis unreachable: 503 `rate_limit_unavailable` at once (ScaledThrottlerGuard).
 * The limit per signed-in caller runs after authentication (iam/auth,
 * UserThrottlerGuard): this one comes first, before anyone is known.
 */
@Module({
  imports: [
    ConfigModule.forFeature(throttlingConfig),
    ThrottlerModule.forRootAsync({
      imports: [
        ConfigModule.forFeature(throttlingConfig),
        ConfigModule.forFeature(redisConfig),
      ],
      inject: [throttlingConfig.KEY, redisConfig.KEY],
      useFactory: (
        config: ConfigType<typeof throttlingConfig>,
        redis: ConfigType<typeof redisConfig>,
      ) => ({
        throttlers: [{ ttl: minutes(1), limit: config.perIp }],
        errorMessage: TOO_MANY_REQUESTS,
        // Its own connection, which fails fast (no offline queue, a reply
        // within a second): on the shared one, which waits for Redis, every
        // request hung in this guard during an outage and ran when Redis came
        // back. A client, not its options: a client the storage makes itself
        // closes as the shutdown starts, and every request of the drain got 503.
        storage:
          config.store === 'redis'
            ? new ThrottlerStorageRedisService(
                new Redis({
                  ...producerRedisOptions(redis),
                  keyPrefix: `${redis.prefix}:`,
                  commandTimeout: 1000,
                }),
              )
            : undefined,
      }),
    }),
  ],
  providers: [
    ScaledThrottlerGuard,
    { provide: APP_GUARD, useExisting: ScaledThrottlerGuard },
  ],
})
export class ThrottlingModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @InjectThrottlerStorage() private readonly storage: ThrottlerStorage,
  ) {}

  /**
   * Before the first request, which a connection still opening answers with
   * a 503. Without Redis the app starts all the same, 2 s later at most.
   */
  async onModuleInit() {
    if (!(this.storage instanceof ThrottlerStorageRedisService)) return;
    const redis = this.storage.redis as Redis;
    if (redis.status === 'ready') return;
    const signal = AbortSignal.timeout(2000);
    await once(redis, 'ready', { signal }).catch(() => {});
  }

  /** After the server closed: every request until then is counted. */
  async onApplicationShutdown() {
    if (this.storage instanceof ThrottlerStorageRedisService) {
      await closeRedis(this.storage.redis as Redis);
    }
  }
}
