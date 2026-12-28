import { createHash } from 'node:crypto';
import {
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NodeRequest as Request } from '@nestjs/platform-node';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  minutes,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { ScaledThrottlerGuard } from '../../core/throttling/scaled-throttler.guard.js';
import { throttlingConfig } from '../../core/throttling/throttling.config.js';
import { ApiKeyAuth } from './api-key-auth.provider.js';
import { principalKey, type RequestPrincipal } from './principal.js';

/**
 * What `@SkipThrottle()` sets (@nestjs/throttler's THROTTLER_SKIP + name):
 * `{ default: true }` skips both limits, `{ user: true }` this one alone.
 */
const SKIPPED = ['THROTTLER:SKIPdefault', 'THROTTLER:SKIPuser'];

export interface UserThrottleOptions {
  /** Routes of the same name draw from one count; without it, a route has its own. */
  name?: string;
  /** Requests per `ttl` from one signed-in caller. */
  limit: number;
  /** The window, in milliseconds (`minutes(15)`). */
  ttl: number;
  /**
   * Only the requests this holds for; the others keep the default.
   * `ownLimit` is the API client's `rateLimitPerMinute`, null without one: a
   * limit that raises the default leaves such a client its own.
   */
  when?: (request: Request, ownLimit: number | null) => boolean;
}

const USER_THROTTLE = Symbol('user-throttle');

/**
 * A route's own limit per signed-in caller, in place of the default
 * (RATE_LIMIT_PER_CALLER a minute, or an API client's own): for a route
 * that takes no email (the user is known from the credential), so
 * guessing one account's password from many addresses is limited too.
 */
export const UserThrottle = (options: UserThrottleOptions) =>
  SetMetadata(USER_THROTTLE, options);

/**
 * The limit per signed-in caller on every route, on top of the
 * global guard's per address (core/throttling), so many callers behind one
 * address don't share one counter and one caller from many addresses
 * doesn't escape it (the nestjs-production skill: per-user limits need the
 * guard after authentication). An API client with a limit of its own
 * (`rateLimitPerMinute`, set through the api-clients routes) counts against
 * that instead of the default, so a bulk import is sized for it alone; a
 * route's `@UserThrottle()` still wins. A delegated principal is counted
 * on its own, at the default. Global, registered after the principal's
 * guard (AuthModule). Counted per route (or per `name`) in the same storage
 * (Redis), under the throttler name `user`; past the limit, 429 `rate_limited`
 * with `Retry-After` (and `Retry-After-user`). `@SkipThrottle()` skips it too.
 *
 * Custom: the throttler's own guard runs before authentication, when the
 * request has no user yet. RATE_LIMIT_MULTIPLIER raises it too
 * (ScaledThrottlerGuard).
 */
@Injectable()
export class UserThrottlerGuard extends ScaledThrottlerGuard {
  private readonly perCaller: number;

  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    @Inject(throttlingConfig.KEY)
    config: ConfigType<typeof throttlingConfig>,
    private readonly apiKeys: ApiKeyAuth,
  ) {
    super(options, storage, reflector, config);
    this.perCaller = config.perCaller;
  }

  /** The caller's limit a minute where the route sets none. */
  protected defaultLimitOf(caller: RequestPrincipal): number {
    switch (caller.kind) {
      case 'client':
        return this.apiKeys.rateLimitOf(caller) ?? this.perCaller;
      case 'user':
      case 'delegated':
        return this.perCaller;
      default:
        return caller satisfies never;
    }
  }

  protected override hasOwnLimit(context: ExecutionContext) {
    return (
      this.reflector.getAllAndOverride<UserThrottleOptions | undefined>(
        USER_THROTTLE,
        [context.getHandler(), context.getClass()],
      ) !== undefined
    );
  }

  override async canActivate(context: ExecutionContext) {
    if (await this.shouldSkip(context)) return true;
    const targets = [context.getHandler(), context.getClass()];
    if (
      SKIPPED.some((key) =>
        this.reflector.getAllAndOverride<boolean>(key, targets),
      )
    ) {
      return true;
    }
    const { req } = this.getRequestResponse(context);
    const caller = (req as { user?: RequestPrincipal | null }).user;
    if (!caller) {
      return true; // nobody signed in: the address's limit is the one
    }
    const own = this.reflector.getAllAndOverride<
      UserThrottleOptions | undefined
    >(USER_THROTTLE, targets);
    const ownLimit =
      caller.kind === 'client' ? this.apiKeys.rateLimitOf(caller) : null;
    const options: UserThrottleOptions =
      own && (own.when?.(req as unknown as Request, ownLimit) ?? true)
        ? own
        : { limit: this.defaultLimitOf(caller), ttl: minutes(1) };
    return this.handleRequest({
      context,
      limit: options.limit,
      ttl: options.ttl,
      blockDuration: options.ttl,
      throttler: { name: 'user', limit: options.limit, ttl: options.ttl },
      getTracker: async () => principalKey(caller),
      generateKey: (ctx, tracker, name) =>
        options.name
          ? createHash('sha256')
              .update(`user:${options.name}:${tracker}`)
              .digest('hex')
          : this.generateKey(ctx, tracker, name),
    });
  }
}
