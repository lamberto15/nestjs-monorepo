import { Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { OnEvent } from '@nestjs/event-emitter';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayDisconnect,
  type OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { SkipThrottle } from '@nestjs/throttler';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import {
  ACCESS_EVENTS,
  type AbilitiesChangedEvent,
} from '../../iam/access/access.events.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal, RequestPrincipal } from '../../iam/auth/principal.js';
import { REALTIME_NAMESPACE } from './realtime.adapter.js';
import {
  RealtimeRoom,
  type RealtimeRoomCheck,
  ROOM_KIND,
} from './realtime-room.js';
import { moduleRoom, parseModuleRoom } from './realtime.rooms.js';

/** setTimeout's longest delay (2^31 - 1 ms, about 24.8 days); a longer one is armed in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What `join` and `leave` take: a kind a module declared and one of its keys. */
const roomRequest = z.object({
  kind: z.string().regex(ROOM_KIND),
  key: z.string().min(1).max(200),
});

/**
 * Modules' rooms (README.md, "A module's rooms"): a socket asks to `join`
 * one, the room kind's `@RealtimeRoom()` check decides, in the principal's
 * tenant, before the join and again right after it (an access change in
 * between found the socket outside the room); then, on every instance,
 * whenever a tenant's abilities change (`access.abilities-changed`) or a
 * timed role grant / unit membership (`validFrom`/`validTo`) passes, this
 * instance's sockets in those rooms are asked again and those that no longer
 * pass leave. On the namespace of RealtimeGateway, which authenticates the
 * sockets.
 */
@SkipThrottle()
@WebSocketGateway({ namespace: REALTIME_NAMESPACE })
export class RealtimeRoomsGateway
  implements OnGatewayInit, OnGatewayDisconnect, OnModuleInit
{
  private readonly logger = new Logger('Realtime');
  private readonly checks = new Map<string, RealtimeRoomCheck>();
  private readonly timers = new WeakMap<Socket, NodeJS.Timeout>();
  private server?: Namespace;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly tenancy: Tenancy,
    @Optional() private readonly access?: AccessService,
  ) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getProviders({
      metadataKey: RealtimeRoom.KEY,
    })) {
      const kind = this.discovery.getMetadataByDecorator(RealtimeRoom, wrapper);
      const check = wrapper.instance as RealtimeRoomCheck | undefined;
      if (!kind || !check) continue;
      if (!ROOM_KIND.test(kind)) {
        throw new Error(
          `"${kind}" is no realtime room kind: lowercase, as invoice or work-order.`,
        );
      }
      if (this.checks.has(kind) && this.checks.get(kind) !== check) {
        throw new Error(`Two providers declare the realtime room "${kind}".`);
      }
      this.checks.set(kind, check);
    }
  }

  afterInit(server: Namespace) {
    this.server = server;
  }

  handleDisconnect(client: Socket) {
    this.clearTimer(client);
  }

  /** `socket.emitWithAck('join', { kind, key })`: `{ joined }`, false when the check refuses (or there is no such kind). */
  @Can.Anyone()
  @SubscribeMessage('join')
  async join(
    @CurrentUser() user: RequestPrincipal,
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ) {
    const request = roomRequest.safeParse(body);
    if (!request.success || !user.tenantId) {
      return { joined: false };
    }
    const { kind, key } = request.data;
    const room = moduleRoom(user.tenantId, kind, key);
    if (!(await this.passes(user, kind, key))) {
      return { joined: false };
    }
    await client.join(room);
    if (!(await this.passes(user, kind, key))) {
      await client.leave(room);
      return { joined: false };
    }
    await this.armValidityTimer(client, user);
    return { joined: true };
  }

  /** `socket.emitWithAck('leave', { kind, key })`: `{ joined: false }`. */
  @Can.Anyone()
  @SubscribeMessage('leave')
  async leave(
    @CurrentUser() user: RequestPrincipal,
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ) {
    const request = roomRequest.safeParse(body);
    if (request.success && user.tenantId) {
      const { kind, key } = request.data;
      await client.leave(moduleRoom(user.tenantId, kind, key));
      if (!this.hasModuleRooms(client, user.tenantId)) {
        this.clearTimer(client);
      }
    }
    return { joined: false };
  }

  /**
   * A tenant's roles, grants or units changed (here, or on another instance:
   * AccessService emits it on each): every room this instance's sockets of
   * that tenant are in is asked again, and a socket that no longer passes
   * leaves it. `tenantId` null: every tenant's.
   */
  @OnEvent(ACCESS_EVENTS.abilitiesChanged)
  recheck({ tenantId }: AbilitiesChangedEvent) {
    for (const client of this.server?.sockets.values() ?? []) {
      const user = client.data.principal as Principal | undefined;
      if (
        !user ||
        user.kind === 'system' ||
        !user.tenantId ||
        (tenantId !== null && user.tenantId !== tenantId)
      ) {
        continue;
      }
      void this.recheckSocket(client, user);
    }
  }

  private async recheckSocket(client: Socket, user: RequestPrincipal) {
    if (client.connected === false || !user.tenantId) {
      this.clearTimer(client);
      return;
    }
    const rooms = [...client.rooms]
      .map((room) => ({ room, parsed: parseModuleRoom(room, user.tenantId!) }))
      .filter(
        (
          entry,
        ): entry is { room: string; parsed: { kind: string; key: string } } =>
          entry.parsed !== undefined,
      );
    if (rooms.length === 0) {
      this.clearTimer(client);
      return;
    }
    for (const { room, parsed } of rooms) {
      if (!(await this.passes(user, parsed.kind, parsed.key))) {
        await client.leave(room);
      }
    }
    if (this.hasModuleRooms(client, user.tenantId)) {
      await this.armValidityTimer(client, user);
    } else {
      this.clearTimer(client);
    }
  }

  private hasModuleRooms(client: Socket, tenantId: string) {
    for (const room of client.rooms) {
      if (parseModuleRoom(room, tenantId)) {
        return true;
      }
    }
    return false;
  }

  private clearTimer(client: Socket) {
    clearTimeout(this.timers.get(client));
    this.timers.delete(client);
  }

  /**
   * Schedules a room re-check for the principal's next timed role grant or
   * unit membership boundary (`validFrom`/`validTo`), without polling.
   */
  private async armValidityTimer(client: Socket, user: RequestPrincipal) {
    if (!this.access || !user.tenantId || client.connected === false) {
      return;
    }
    let nextAt: number | undefined;
    try {
      nextAt = await this.tenancy.run(user.tenantId, () =>
        this.access!.nextAbilityChange(user),
      );
    } catch {
      return;
    }
    if (nextAt === undefined) {
      this.clearTimer(client);
      return;
    }
    this.schedule(client, nextAt + 5, () => {
      void this.recheckSocket(client, user);
    });
  }

  private schedule(client: Socket, at: number, due: () => void) {
    this.clearTimer(client);
    const delay = at - Date.now();
    if (delay <= 0) {
      due();
      return;
    }
    const timer = setTimeout(
      () => {
        this.timers.delete(client);
        if (client.connected !== false) {
          this.schedule(client, at, due);
        }
      },
      Math.min(delay, MAX_TIMER_MS),
    );
    timer.unref();
    this.timers.set(client, timer);
  }

  /** The kind's check, in the principal's tenant; an unknown kind or a failure is no. */
  private async passes(user: RequestPrincipal, kind: string, key: string) {
    const check = this.checks.get(kind);
    if (!check || !user.tenantId) {
      return false;
    }
    try {
      return (
        (await this.tenancy.run(user.tenantId, () =>
          check.mayJoin(user, key),
        )) === true
      );
    } catch (error) {
      this.logger.error(
        `Checking the realtime room "${kind}" failed`,
        error instanceof Error ? error.stack : String(error),
      );
      return false;
    }
  }
}
