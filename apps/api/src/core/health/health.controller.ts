import {
  Controller,
  Get,
  Inject,
  type OnModuleDestroy,
  ServiceUnavailableException,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { DiscoveryService } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { Public } from '@nestjs/authentication';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowInMaintenance } from '../http/maintenance.js';
import { observabilityConfig } from '../observability/observability.config.js';
import { queuesConfig } from '../queues/queues.config.js';
import { readinessChecks } from './readiness.js';

/**
 * For load balancers and orchestrators:
 *
 * - `GET /health/ready` (readiness; `GET /health` is the same check): 200
 *   when every `@ReadinessCheck()` of the app answers, 503 when one doesn't
 *   or while the app shuts down.
 * - `GET /health/live` (liveness): 200 while the process serves requests,
 *   draining included.
 *
 * And for people: `GET /health/version`, the version and the commit being run,
 * which the web app's user menu shows.
 */
// Probes are never rate limited.
@Public()
@SkipThrottle()
@AllowInMaintenance()
@ApiExcludeController()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController implements OnModuleDestroy {
  private closing = false;

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicator: HealthIndicatorService,
    private readonly discovery: DiscoveryService,
    @Inject(queuesConfig.KEY)
    private readonly queues: ConfigType<typeof queuesConfig>,
    @Inject(observabilityConfig.KEY)
    private readonly build: ConfigType<typeof observabilityConfig>,
  ) {}

  /**
   * Readiness turns 503 as the shutdown starts. Terminus does it only in
   * beforeApplicationShutdown, after every onModuleDestroy: after the queue
   * workers (APP_ROLE=all) waited for their running jobs, so the balancer
   * kept sending requests for the whole wait. This module's hooks run
   * before those of the global modules that wait (BullMQ, outbox,
   * workflows).
   */
  onModuleDestroy() {
    this.closing = true;
  }

  @Get(['', 'ready'])
  @HealthCheck()
  ready() {
    if (this.closing) {
      // Terminus's own answer while it drains. With `retryAfter` it is logged
      // as a refusal: not as an error of the app, at every deploy.
      throw new ServiceUnavailableException({
        status: 'shutting_down',
        info: {},
        error: {},
        details: {},
        retryAfter: 1,
      });
    }
    const checks = readinessChecks(this.discovery, this.queues.role);
    return this.health.check(
      checks.map(
        ({ name, indicator }) =>
          () =>
            this.indicator
              .check(name)
              .attempt(() => indicator.check())
              .withTimeout(2000),
      ),
    );
  }

  /**
   * Not through Terminus: its graceful shutdown answers every check 503
   * while the app drains, and a failing liveness probe means "restart me",
   * which a draining process doesn't want. Terminus's body, with no checks.
   */
  @Get('live')
  live() {
    return { status: 'ok', info: {}, error: {}, details: {} };
  }

  /** The shape of the web app's own `/version.json`: empty when unknown. */
  @Get('version')
  version() {
    return {
      sha: this.build.release ?? '',
      version: this.build.version ?? '',
    };
  }
}
