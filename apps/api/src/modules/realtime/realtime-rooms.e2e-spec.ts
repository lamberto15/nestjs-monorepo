import type { AddressInfo } from 'node:net';
import { TransactionHost } from '@nestjs-cls/transactional';
import { Injectable, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Can, Policy } from '@nestjs/authorization';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import { SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { z } from 'zod';
import {
  accessModules,
  member,
  roleIds,
  tenantWithAdmin,
} from '../../../test/access.js';
import type { Database } from '../../core/database/database.js';
import { HttpConventionsModule } from '../../core/http/http-conventions.module.js';
import { createHttpAdapter, setupHttp } from '../../core/http/http-setup.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { AccessService } from '../../iam/access/access.service.js';
import { MembersService } from '../../iam/access/members.service.js';
import { definePermissions } from '../../iam/access/permissions.js';
import {
  organizationalUnitClosure,
  organizationalUnitMemberships,
  organizationalUnits,
} from '../../iam/organization/organization.tables.js';
import type {
  Principal,
  RequestPrincipal,
  UserPrincipal,
} from '../../iam/auth/principal.js';
// socket.io-client is a devDependency of apps/api (package.json).
import { io, type Socket } from 'socket.io-client';
import { RealtimeRoom, type RealtimeRoomCheck } from './realtime-room.js';
import { REALTIME_NAMESPACE, setupRealtime } from './realtime.adapter.js';
import { defineRealtimeEvent } from './realtime.events.js';
import { RealtimeModule } from './realtime.module.js';
import { Realtime } from './realtime.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  // Both instances on one Redis prefix: one socket.io adapter, one access cache channel.
  process.env.REDIS_PREFIX = `test-realtime-rooms-${process.pid}-${Date.now()}`;
});

const invoiceChanged = defineRealtimeEvent(
  'invoice.changed',
  z.object({ id: z.string() }),
);

/** A module's room: whoever may read invoices (an editor) hears an invoice's events. */
@Injectable()
@RealtimeRoom('invoice')
class InvoiceRoom implements RealtimeRoomCheck {
  constructor(private readonly access: AccessService) {}
  mayJoin(principal: RequestPrincipal) {
    return this.access.can(principal, 'read', 'Invoice');
  }
}

/** A room gated by membership in the unit named by `key`. */
@Injectable()
@RealtimeRoom('unit-desk')
class UnitDeskRoom implements RealtimeRoomCheck {
  constructor(private readonly access: AccessService) {}
  async mayJoin(principal: RequestPrincipal, key: string) {
    const scope = await this.access.unitContext(principal);
    return scope.directUnitIds.includes(key);
  }
}

@Policy()
class InvoicePolicy {
  constructor(private readonly access: AccessService) {}
  read(user: Principal | null) {
    return this.access.can(user, 'read', 'Invoice');
  }
}

/** A message guarded by a policy that reads the tenant's roles. */
@WebSocketGateway({ namespace: REALTIME_NAMESPACE })
class InvoiceGateway {
  @Can(InvoicePolicy, 'read')
  @SubscribeMessage('invoice.peek')
  peek() {
    return 'ok';
  }
}

@Module({
  imports: [
    AccessModule.forFeature(
      definePermissions({
        subjects: { Invoice: { actions: { read: [] } } },
        seedRoles: [
          {
            key: 'editor',
            permissions: [
              { subject: 'Invoice', action: 'read', conditions: [] },
            ],
          },
        ],
      }),
    ),
    RealtimeModule,
  ],
  providers: [InvoiceRoom, UnitDeskRoom, InvoicePolicy, InvoiceGateway],
})
class InvoicesModule {}

/** One instance: the app on a random port, with the socket.io adapter main.ts sets. */
async function boot() {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ ignoreEnvFile: true }),
      HttpConventionsModule,
      ...accessModules(),
      InvoicesModule,
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestNodeApplication>(
    createHttpAdapter(),
    { logger: false },
  );
  setupHttp(app);
  setupRealtime(app);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}/realtime` };
}

type Room = { kind: string; key: string };

describe("realtime: a module's rooms, on two instances", () => {
  /** Where the changes and pushes are made. */
  let a: NestNodeApplication;
  /** Where the sockets are. */
  let b: NestNodeApplication;
  let bUrl: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    ({ app: a } = await boot());
    ({ app: b, url: bUrl } = await boot());
  });

  afterAll(async () => {
    for (const socket of sockets) socket.disconnect();
    await b.close();
    await a.close();
  });

  async function connect(headers: Record<string, string>) {
    const socket = io(bUrl, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: headers,
    });
    sockets.push(socket);
    await new Promise((resolve, reject) => {
      socket.once('connect', () => resolve(undefined));
      socket.once('connect_error', reject);
    });
    return socket;
  }

  const join = (socket: Socket, room: Room) =>
    socket.emitWithAck('join', room) as Promise<{ joined: boolean }>;

  const rooms = async (socket: Socket) =>
    ((await socket.emitWithAck('whoami')) as { rooms: string[] }).rooms;

  /** The payload of the socket's next invoice.changed, or null after a short wait. */
  const heard = (socket: Socket, ms = 1500) =>
    new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        socket.off('invoice.changed', listener);
        resolve(null);
      }, ms);
      const listener = (data: unknown) => {
        clearTimeout(timer);
        resolve(data);
      };
      socket.once('invoice.changed', listener);
    });

  /** Pushed from instance A, in the tenant. */
  const push = (tenantId: string, id: string) =>
    a.get(Tenancy).run(tenantId, async () => {
      a.get(Realtime).toRoom('invoice', id, invoiceChanged, { id });
    });

  it('lets in who passes the check, and pushes to them from another instance', async () => {
    const { tenantId } = await tenantWithAdmin(a);
    const editor = await member(a, tenantId, ['editor']);
    const viewer = await member(a, tenantId, ['viewer']);
    const e = await connect(editor.headers);
    const v = await connect(viewer.headers);

    expect(await join(e, { kind: 'invoice', key: 'i1' })).toEqual({
      joined: true,
    });
    expect(await join(v, { kind: 'invoice', key: 'i1' })).toEqual({
      joined: false,
    });
    expect(await join(e, { kind: 'unknown', key: 'i1' })).toEqual({
      joined: false,
    });
    expect(await rooms(e)).toContain(`tenant:${tenantId}:room:invoice:i1`);

    const toEditor = heard(e);
    const toViewer = heard(v, 500);
    await push(tenantId, 'i1');
    expect(await toEditor).toEqual({ id: 'i1' });
    expect(await toViewer).toBeNull();

    // Another invoice's room is another audience.
    const other = heard(e, 500);
    await push(tenantId, 'i2');
    expect(await other).toBeNull();

    // Left: nothing more.
    expect(
      await e.emitWithAck('leave', { kind: 'invoice', key: 'i1' }),
    ).toEqual({ joined: false });
    const after = heard(e, 500);
    await push(tenantId, 'i1');
    expect(await after).toBeNull();
  });

  it('removes a socket whose permission is revoked while it listens, on the instance it is connected to', async () => {
    const { tenantId, admin } = await tenantWithAdmin(a);
    const editor = await member(a, tenantId, ['editor']);
    const keeps = await member(a, tenantId, ['editor']);
    const e = await connect(editor.headers);
    const k = await connect(keeps.headers);
    expect(await join(e, { kind: 'invoice', key: 'i1' })).toEqual({
      joined: true,
    });
    expect(await join(k, { kind: 'invoice', key: 'i1' })).toEqual({
      joined: true,
    });

    // On instance A: its access cache drops the tenant and tells B, whose sockets are asked again.
    const changed = await a.inject({
      method: 'PATCH',
      url: `/v1/access/users/${editor.id}`,
      headers: admin.headers,
      payload: { roleIds: await roleIds(a, tenantId, 'viewer') },
    });
    expect(changed.statusCode).toBe(204);
    const room = `tenant:${tenantId}:room:invoice:i1`;
    await vi.waitFor(async () => expect(await rooms(e)).not.toContain(room), {
      timeout: 5000,
    });
    expect(e.connected).toBe(true);
    expect(await rooms(k)).toContain(room);

    const toRevoked = heard(e, 500);
    const toKept = heard(k);
    await push(tenantId, 'i1');
    expect(await toRevoked).toBeNull();
    expect(await toKept).toEqual({ id: 'i1' });
  });

  it('asks nobody again about a change that is rolled back', async () => {
    const { tenantId, admin } = await tenantWithAdmin(a);
    const editor = await member(a, tenantId, ['editor']);
    const e = await connect(editor.headers);
    await join(e, { kind: 'invoice', key: 'i1' });
    const viewer = await roleIds(a, tenantId, 'viewer');

    // On the socket's own instance, in a transaction larger than the change's.
    const changed = b.get(Tenancy).run(tenantId, () =>
      b.get(TransactionHost).withTransaction(async () => {
        await b
          .get(MembersService)
          .update(
            { kind: 'user', ...admin } as unknown as UserPrincipal,
            editor.id,
            {
              roleIds: viewer,
            },
          );
        // A check started here would have read the change by now.
        for (let i = 0; i < 10; i++) {
          await b.get(MembersService).find(editor.id);
        }
        throw new Error('rolled back');
      }),
    );
    await expect(changed).rejects.toThrow('rolled back');
    expect(await rooms(e)).toContain(`tenant:${tenantId}:room:invoice:i1`);
  });

  it("keeps a key of another tenant's room apart: the room is the joiner's tenant's", async () => {
    const first = await tenantWithAdmin(a);
    const second = await tenantWithAdmin(a);
    const inFirst = await member(a, first.tenantId, ['editor']);
    const inSecond = await member(a, second.tenantId, ['editor']);
    const s1 = await connect(inFirst.headers);
    const s2 = await connect(inSecond.headers);
    // Same kind and key, both may read invoices: each joins its own tenant's room.
    await join(s1, { kind: 'invoice', key: 'shared' });
    await join(s2, { kind: 'invoice', key: 'shared' });
    expect(await rooms(s2)).toContain(
      `tenant:${second.tenantId}:room:invoice:shared`,
    );
    expect(
      (await rooms(s2)).some((room) => room.includes(first.tenantId)),
    ).toBe(false);

    const toFirst = heard(s1);
    const toSecond = heard(s2, 500);
    await push(first.tenantId, 'shared');
    expect(await toFirst).toEqual({ id: 'shared' });
    expect(await toSecond).toBeNull();
  });

  it("runs a socket message in the principal's tenant, so a @Can() policy reads its roles", async () => {
    const { tenantId } = await tenantWithAdmin(a);
    const editor = await member(a, tenantId, ['editor']);
    const viewer = await member(a, tenantId, ['viewer']);
    const e = await connect(editor.headers);
    const v = await connect(viewer.headers);
    expect(await e.timeout(2000).emitWithAck('invoice.peek', {})).toBe('ok');
    const refused = new Promise((resolve) => v.once('exception', resolve));
    v.emit('invoice.peek', {});
    expect(await refused).toMatchObject({ status: 'error' });
  });

  it("removes a socket from a module room when its unit membership's validTo passes, with no event emitted", async () => {
    const { tenantId } = await tenantWithAdmin(a);
    const agent = await member(a, tenantId, ['viewer']);
    const db = a.get<Database>(getDrizzleToken());
    const unitId = await a.get(Tenancy).run(tenantId, async () => {
      const [unit] = await db
        .insert(organizationalUnits)
        .values({ name: 'Shift A' })
        .returning({ id: organizationalUnits.id });
      await db.insert(organizationalUnitClosure).values({
        ancestorId: unit!.id,
        descendantId: unit!.id,
        depth: 0,
      });
      await db.insert(organizationalUnitMemberships).values({
        userId: agent.id,
        unitId: unit!.id,
        validFrom: new Date(Date.now() - 60_000),
        validTo: new Date(Date.now() + 1500),
      });
      return unit!.id;
    });

    const s = await connect(agent.headers);
    expect(await join(s, { kind: 'unit-desk', key: unitId })).toEqual({
      joined: true,
    });
    const room = `tenant:${tenantId}:room:unit-desk:${unitId}`;
    expect(await rooms(s)).toContain(room);

    // No access.abilities-changed event is emitted: the timer armed from validTo re-checks and removes it.
    await vi.waitFor(async () => expect(await rooms(s)).not.toContain(room), {
      timeout: 6000,
    });
    expect(s.connected).toBe(true);
  }, 10_000);
});
