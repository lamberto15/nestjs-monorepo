import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  ReadinessCheck,
  type ReadinessIndicator,
} from '../health/readiness.js';
import { redisConfig } from './redis.config.js';
import { RedisService } from './redis.service.js';

@Injectable()
@ReadinessCheck('redis')
export class RedisReadiness implements ReadinessIndicator {
  constructor(
    private readonly redis: RedisService,
    @Inject(redisConfig.KEY)
    private readonly config: ConfigType<typeof redisConfig>,
  ) {}

  async check() {
    // Requests go on without it (REDIS_AWAY): not ready, no balancer would send them.
    if (this.config.away === 'refuse' && !(await this.redis.ping())) {
      throw new Error('Redis does not answer');
    }
  }
}
