import type { Reflector } from '@nestjs/core';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Socket } from 'socket.io';
import type { ApiKeyAuth } from '../../iam/auth/api-key-auth.provider.js';
import { MessageLimit } from './realtime.limit.js';

describe('MessageLimit', () => {
  const increment = vi.fn<ThrottlerStorage['increment']>();
  const limit = new MessageLimit(
    { throttlers: [] },
    { increment },
    {} as Reflector,
    {
      store: 'redis',
      multiplier: 1,
      perIp: 1200,
      perCaller: 600,
      serveWithoutRedis: false,
    },
    { rateLimitOf: () => null } as unknown as ApiKeyAuth,
  );
  /** A socket whose messages `join` and `leave` have a handler. */
  const socket = {
    data: { principal: { kind: 'user', id: 'u1', tenantId: 't1' } },
    listenerCount: (name: string) => (name === 'other' ? 0 : 1),
  } as unknown as Socket;

  it('refuses a message it cannot count, as a request is refused', async () => {
    increment.mockRejectedValueOnce(new Error('Connection is closed.'));
    expect(await limit.refusal(socket, 'join')).toEqual({
      status: 'error',
      statusCode: 503,
      errorCode: 'rate_limit_unavailable',
      message: 'The service is busy: try again shortly.',
      retryAfter: 2,
    });
  });

  it('counts each message apart, at the limit a request of its caller has, and none that nothing handles', async () => {
    increment.mockClear();
    increment.mockResolvedValue({
      totalHits: 1,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    for (const name of ['join', 'leave', 'other']) {
      expect(await limit.refusal(socket, name)).toBeUndefined();
    }
    expect(increment.mock.calls.map(([key, , most]) => [key, most])).toEqual([
      ['realtime:join:user:u1', 600],
      ['realtime:leave:user:u1', 600],
    ]);
  });
});
