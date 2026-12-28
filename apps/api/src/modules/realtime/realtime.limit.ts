import { HttpStatus, Injectable } from '@nestjs/common';
import { minutes } from '@nestjs/throttler';
import type { Socket } from 'socket.io';
import {
  RATE_LIMIT_UNAVAILABLE,
  TOO_MANY_REQUESTS,
} from '../../core/throttling/scaled-throttler.guard.js';
import {
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';
import { UserThrottlerGuard } from '../../iam/auth/user-throttle.guard.js';

/**
 * The limit per signed-in caller, for a socket's messages: messages of one
 * name count as requests to one route do, in the same storage, over all the
 * caller's sockets. RealtimeGateway asks it before any guard runs, rather than
 * using it as one: PrincipalGuard, which would come first, reads the database.
 */
@Injectable()
export class MessageLimit extends UserThrottlerGuard {
  /** What the client hears (`exception`) when this message may not run. */
  async refusal(client: Socket, message: string) {
    // Nothing handles it, so nothing runs: not counted, as a request to no route.
    if (client.listenerCount(message) === 0) {
      return undefined;
    }
    try {
      const caller = client.data.principal as RequestPrincipal;
      const counted = await this.countOrServe(() =>
        this.storageService.increment(
          `realtime:${message}:${principalKey(caller)}`,
          minutes(1),
          this.scaled(this.defaultLimitOf(caller)),
          minutes(1),
          'user',
        ),
      );
      return counted?.isBlocked
        ? {
            status: 'error',
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            errorCode: 'rate_limited',
            message: TOO_MANY_REQUESTS,
            retryAfter: counted.timeToBlockExpire,
          }
        : undefined;
    } catch (error) {
      const { code, ...rest } = RATE_LIMIT_UNAVAILABLE;
      this.logger.warn(
        `A realtime message refused, ${code}: ${(error as Error).message}`,
      );
      return {
        status: 'error',
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        errorCode: code,
        ...rest,
      };
    }
  }
}
