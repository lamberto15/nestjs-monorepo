import type { INestApplication, INestApplicationContext } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';
import { MaintenanceSource } from '../../core/http/maintenance.js';
import { closeRedis, REDIS } from '../../core/redis/redis.js';
import { discoverOne } from '../../iam/auth/discover.js';

/** The namespace of the gateway (`/realtime`). */
export const REALTIME_NAMESPACE = 'realtime';

/**
 * The Redis channels' prefix, shared by the adapter and the emitter
 * (realtime.service.ts): the app's REDIS_PREFIX, so apps can share a Redis.
 */
export const channelKey = (redis: Redis) =>
  `${redis.options.keyPrefix ?? ''}socket.io`;

/**
 * socket.io with the Redis adapter (docs.nestjs.com/websockets/adapter): what
 * an instance emits reaches the clients connected to every other one. The
 * server takes WebSockets only (`transports: ['websocket']`, as the typed
 * client connects): long-polling spreads one session over several requests,
 * which only works behind a balancer with sticky sessions, and Redis alone
 * doesn't make it work.
 *
 * In maintenance it refuses the handshake's request, as every other one. Not
 * in the gateway's middleware: a client takes that refusal as final, and this
 * one as a network error, so it goes on trying until maintenance has ended.
 */
class RedisIoAdapter extends IoAdapter {
  private closing = false;
  private readonly clients: Redis[];
  private readonly adapter: ReturnType<typeof createAdapter>;

  constructor(
    app: INestApplicationContext,
    redis: Redis,
    private readonly maintenance?: MaintenanceSource,
  ) {
    super(app);
    const pub = this.connection(redis);
    const sub = this.connection(redis);
    this.clients = [pub, sub];
    this.adapter = createAdapter(pub, sub, { key: channelKey(redis) });
  }

  /**
   * A connection for socket.io's adapter, which drops the promises of what it
   * sends: one that is rejected (Redis is gone, the app closes) would end the
   * process.
   */
  private connection(redis: Redis) {
    const client = redis.duplicate();
    for (const name of [
      'publish',
      'subscribe',
      'psubscribe',
      'unsubscribe',
      'punsubscribe',
    ] as const) {
      const send = client[name].bind(client) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      client[name] = ((...args: unknown[]) =>
        send(...args).catch((error: unknown) => {
          if (!this.closing) {
            this.logger.error(`Redis refused ${name}: ${String(error)}`);
          }
        })) as never;
    }
    return client;
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const allowRequest: ServerOptions['allowRequest'] =
      options?.allowRequest ?? ((_request, callback) => callback(null, true));
    const server = super.createIOServer(port, {
      ...options,
      transports: ['websocket'],
      allowRequest: (request, callback) => {
        void Promise.resolve(this.maintenance?.inMaintenance()).then(
          (closed) =>
            closed
              ? callback('maintenance', false)
              : allowRequest(request, callback),
          () => callback('unavailable', false),
        );
      },
    } as ServerOptions);
    server.adapter(this.adapter);
    return server;
  }

  override async close(server: Server) {
    this.closing = true;
    await super.close(server);
    await Promise.all(this.clients.map((client) => closeRedis(client)));
  }
}

/** main.ts, before `listen()`: gateways run on socket.io, fanned out through Redis. */
export function setupRealtime(app: INestApplication) {
  app.useWebSocketAdapter(
    new RedisIoAdapter(
      app,
      app.get<Redis>(REDIS),
      discoverOne<MaintenanceSource>(
        app.get(DiscoveryService, { strict: false }),
        MaintenanceSource,
        'maintenance source (@MaintenanceSource())',
      ),
    ),
  );
}
