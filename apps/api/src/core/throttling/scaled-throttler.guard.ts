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
import { ReplyError } from 'ioredis';
import { throttlingConfig } from './throttling.config.js';

const log = new Logger('Throttler');

/** What a caller over a limit is told, and one that can't be counted: a request, and a socket's message (modules/realtime). */
export const TOO_MANY_REQUESTS = 'Too many requests: try again later.';
export const RATE_LIMIT_UNAVAILABLE = {
  code: 'rate_limit_unavailable',
  message: 'The service is busy: try again shortly.',
  retryAfter: 2,
};

/** What `@Throttle()` sets for the limit per address (@nestjs/throttler's THROTTLER_LIMIT + name). */
const ROUTE_LIMIT = 'THROTTLER:LIMITdefault';

/** After a count that failed, how long the next is not asked for: a Redis that hangs would hold each request for a second. */
const RETRY_MS = 1000;

/** When REDIS_AWAY=serve asks Redis again, for every guard of the process; 0 while it answers. */
let retryAt = 0;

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
  private readonly serveWithoutRedis: boolean;

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    @Inject(throttlingConfig.KEY)
    config: ConfigType<typeof throttlingConfig>,
  ) {
    super(options, storageService, reflector);
    this.multiplier = config.multiplier;
    this.serveWithoutRedis = config.serveWithoutRedis;
    if (this.multiplier !== 1) {
      log.warn(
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
   * logged as an overload. Fail closed: readiness answers 503 without Redis
   * too (core/health). With REDIS_AWAY=serve the request goes on uncounted,
   * unless its route has a limit of its own: the sign-in limits must not lapse.
   */
  protected override async handleRequest(
    requestProps: ThrottlerRequest,
  ): Promise<boolean> {
    const count = () =>
      super.handleRequest({
        ...requestProps,
        limit: this.scaled(requestProps.limit),
      });
    try {
      return this.hasOwnLimit(requestProps.context)
        ? await count()
        : ((await this.countOrServe(count)) ?? true);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(RATE_LIMIT_UNAVAILABLE, {
        cause: error,
      });
    }
  }

  /** Whether the route sets a limit in place of the one every route has. */
  protected hasOwnLimit(context: ExecutionContext) {
    return (
      this.reflector.getAllAndOverride<number | undefined>(ROUTE_LIMIT, [
        context.getHandler(),
        context.getClass(),
      ]) !== undefined
    );
  }

  /**
   * What `count` gives; with REDIS_AWAY=serve, undefined while Redis can't be
   * reached (no connection, no answer in time). One count a second then asks
   * whether it is back. What Redis answers with an error (READONLY, OOM) is
   * a failure whatever the setting says.
   */
  protected async countOrServe<T>(count: () => Promise<T>) {
    if (!this.serveWithoutRedis) return count();
    const now = Date.now();
    if (now < retryAt) return undefined;
    if (retryAt) retryAt = now + RETRY_MS;
    try {
      const counted = await count();
      this.reached();
      return counted;
    } catch (error) {
      if (error instanceof HttpException) {
        this.reached(); // counted, and over the limit
        throw error;
      }
      if (error instanceof ReplyError) throw error;
      if (!retryAt) {
        log.warn(
          `Redis can't be reached (${(error as Error).message}): requests go on uncounted (REDIS_AWAY=serve).`,
        );
      }
      retryAt = Date.now() + RETRY_MS;
      return undefined;
    }
  }

  private reached() {
    if (retryAt) log.log('Redis answers again: requests are counted.');
    retryAt = 0;
  }
}
