import {
  HttpException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type ExecutionContext,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerRequest,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { throttlingConfig } from './throttling.config.js';

/** What a caller over a limit is told, and one that can't be counted: a request, and a socket's message (modules/realtime). */
export const TOO_MANY_REQUESTS = 'Too many requests: try again later.';
export const RATE_LIMIT_UNAVAILABLE = {
  code: 'rate_limit_unavailable',
  message: 'The service is busy: try again shortly.',
  retryAfter: 2,
};

/**
 * ThrottlerGuard with every limit multiplied by RATE_LIMIT_MULTIPLIER (1
 * unless set): the load test raises the limits rather than turning them off,
 * so the guard still runs, and costs, what it costs in production.
 *
 * Custom: @nestjs/throttler resolves a function `limit` for the module's
 * throttlers, but a route's `@Throttle({ limit: 5 })` replaces it with a
 * plain number; scaling the resolved limit in handleRequest covers both.
 */
@Injectable()
export class ScaledThrottlerGuard extends ThrottlerGuard {
  protected readonly multiplier: number;

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    @Inject(throttlingConfig.KEY)
    config: ConfigType<typeof throttlingConfig>,
  ) {
    super(options, storageService, reflector);
    this.multiplier = config.multiplier;
    if (this.multiplier !== 1) {
      new Logger('Throttler').warn(
        `RATE_LIMIT_MULTIPLIER=${this.multiplier}: every rate limit is ${this.multiplier} times higher (load tests only).`,
      );
    }
  }

  /**
   * Only HTTP requests are counted. Nest runs global guards on other
   * contexts too (an MCP tool call, a socket message), where there is no
   * request and so no address: every caller would share one counter. A tool
   * call arrived in an HTTP request that was counted; a socket's messages are
   * counted per caller by modules/realtime (MessageLimit).
   */
  protected override async shouldSkip(context: ExecutionContext) {
    return context.getType() !== 'http' || (await super.shouldSkip(context));
  }

  /** The limit after RATE_LIMIT_MULTIPLIER. */
  protected scaled(limit: number) {
    return limit * this.multiplier;
  }

  /**
   * Plain `Retry-After` on every 429: @nestjs/throttler sends it for the
   * throttler named `default` only, and `Retry-After-<name>` for the others
   * (`user`, `sign-in`…), which clients that back off on the standard header,
   * and browser apps on CORS_ORIGINS (it is the exposed one), never read.
   */
  protected override async throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ) {
    const { res } = this.getRequestResponse(context);
    this.setResponseHeader(res, 'Retry-After', detail.timeToBlockExpire);
    return super.throwThrottlingException(context, detail);
  }

  /**
   * The storage unreachable (Redis down: its connection fails fast,
   * ThrottlingModule) is a 503 `rate_limit_unavailable` with Retry-After,
   * logged as an overload. Fail closed: readiness already answers 503
   * without Redis (core/health), and the sign-in limits must not lapse.
   */
  protected override async handleRequest(
    requestProps: ThrottlerRequest,
  ): Promise<boolean> {
    try {
      return await super.handleRequest({
        ...requestProps,
        limit: this.scaled(requestProps.limit),
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(RATE_LIMIT_UNAVAILABLE, {
        cause: error,
      });
    }
  }
}
