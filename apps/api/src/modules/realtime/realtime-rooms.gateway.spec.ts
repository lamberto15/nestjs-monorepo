import { Logger } from '@nestjs/common';
import type { DiscoveryService } from '@nestjs/core';
import type { Namespace, Socket } from 'socket.io';
import type { Tenancy } from '../../core/tenancy/tenancy.service.js';
import type { AccessService } from '../../iam/access/access.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { RealtimeRoomsGateway } from './realtime-rooms.gateway.js';
import type { RealtimeRoomCheck } from './realtime-room.js';
import { moduleRoom } from './realtime.rooms.js';

const T1 = '00000000-0000-4000-8000-000000000001';
const T2 = '00000000-0000-4000-8000-000000000002';

const user = (tenantId: string | null = T1) =>
  ({ kind: 'user', id: 'u1', tenantId }) as RequestPrincipal;

/** A socket whose rooms are a Set, as socket.io's. */
function socket(principal: RequestPrincipal) {
  const rooms = new Set<string>(['own-id']);
  return {
    rooms,
    data: { principal },
    join: vi.fn((room: string) => void rooms.add(room)),
    leave: vi.fn((room: string) => void rooms.delete(room)),
  } as unknown as Socket & { rooms: Set<string> };
}

function gateway(
  declared: Record<string, RealtimeRoomCheck>,
  sockets: Socket[] = [],
  access?: Pick<AccessService, 'nextAbilityChange'>,
) {
  const wrappers = Object.entries(declared).map(([kind, instance]) => ({
    kind,
    instance,
  }));
  const run = vi.fn((_tenantId: string, work: () => Promise<unknown>) =>
    work(),
  );
  const rooms = new RealtimeRoomsGateway(
    {
      getProviders: () => wrappers,
      getMetadataByDecorator: (_: unknown, wrapper: { kind: string }) =>
        wrapper.kind,
    } as unknown as DiscoveryService,
    { run } as unknown as Tenancy,
    access as AccessService | undefined,
  );
  rooms.onModuleInit();
  rooms.afterInit({
    sockets: new Map(sockets.map((s, i) => [String(i), s])),
  } as unknown as Namespace);
  return { rooms, run };
}

/** The checks under way settle. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('RealtimeRoomsGateway', () => {
  it("joins a room that passes its check, run in the principal's tenant", async () => {
    const mayJoin = vi.fn().mockResolvedValue(true);
    const { rooms, run } = gateway({ invoice: { mayJoin } });
    const client = socket(user());
    expect(
      await rooms.join(user(), client, { kind: 'invoice', key: 'i1' }),
    ).toEqual({ joined: true });
    expect(client.rooms).toContain(moduleRoom(T1, 'invoice', 'i1'));
    expect(mayJoin).toHaveBeenCalledWith(user(), 'i1');
    expect(run).toHaveBeenCalledWith(T1, expect.any(Function));
  });

  it('refuses an unknown kind, a malformed request, a principal without a tenant, a no and a failing check', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { rooms } = gateway({
      invoice: { mayJoin: () => Promise.resolve(false) },
      order: { mayJoin: () => Promise.reject(new Error('down')) },
      report: { mayJoin: () => Promise.resolve(true) },
    });
    const client = socket(user());
    for (const [principal, body] of [
      [user(), { kind: 'unknown', key: 'x' }],
      [user(), { kind: 'report' }],
      [user(), 'report:x'],
      [user(null), { kind: 'report', key: 'x' }],
      [user(), { kind: 'invoice', key: 'x' }],
      [user(), { kind: 'order', key: 'x' }],
    ] as const) {
      expect(await rooms.join(principal, client, body)).toEqual({
        joined: false,
      });
    }
    expect(client.rooms).toEqual(new Set(['own-id']));
  });

  it('leaves at once when access changed between the check and the join', async () => {
    const mayJoin = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { rooms } = gateway({ invoice: { mayJoin } });
    const client = socket(user());
    expect(
      await rooms.join(user(), client, { kind: 'invoice', key: 'i1' }),
    ).toEqual({ joined: false });
    expect(client.rooms).not.toContain(moduleRoom(T1, 'invoice', 'i1'));
  });

  it('arms no timer for a socket that disconnected while its next timed change was asked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const client = socket(user());
      const nextAbilityChange = vi.fn(async () => {
        Object.assign(client, { connected: false });
        return Date.now() + 60_000;
      });
      const { rooms } = gateway(
        { invoice: { mayJoin: async () => true } },
        [],
        {
          nextAbilityChange,
        },
      );
      await rooms.join(user(), client, { kind: 'invoice', key: 'i1' });
      expect(nextAbilityChange).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a room on request', async () => {
    const { rooms } = gateway({ invoice: { mayJoin: async () => true } });
    const client = socket(user());
    await rooms.join(user(), client, { kind: 'invoice', key: 'i1' });
    expect(
      await rooms.leave(user(), client, { kind: 'invoice', key: 'i1' }),
    ).toEqual({ joined: false });
    expect(client.rooms).not.toContain(moduleRoom(T1, 'invoice', 'i1'));
  });

  it("asks again when a tenant's abilities change: who no longer passes leaves, another tenant's sockets are not asked", async () => {
    let allowed = true;
    const mayJoin = vi.fn(async (_: RequestPrincipal, key: string) =>
      key === 'kept' ? true : allowed,
    );
    const inside = socket(user(T1));
    const outside = socket(user(T2));
    const { rooms } = gateway({ invoice: { mayJoin } }, [inside, outside]);
    for (const client of [inside, outside]) {
      const principal = client.data.principal as RequestPrincipal;
      await rooms.join(principal, client, { kind: 'invoice', key: 'i1' });
      await rooms.join(principal, client, { kind: 'invoice', key: 'kept' });
    }
    allowed = false;
    mayJoin.mockClear();
    rooms.recheck({ tenantId: T1 });
    await settled();
    expect(inside.rooms).not.toContain(moduleRoom(T1, 'invoice', 'i1'));
    expect(inside.rooms).toContain(moduleRoom(T1, 'invoice', 'kept'));
    expect(outside.rooms).toContain(moduleRoom(T2, 'invoice', 'i1'));
    expect(mayJoin).toHaveBeenCalledTimes(2);

    // Every tenant's.
    rooms.recheck({ tenantId: null });
    await settled();
    expect(outside.rooms).not.toContain(moduleRoom(T2, 'invoice', 'i1'));
  });

  it('asks the rooms of many sockets a few at a time', async () => {
    const clients = Array.from({ length: 10 }, () => socket(user()));
    const answers: ((may: boolean) => void)[] = [];
    let mayJoin = () => Promise.resolve(true);
    const { rooms } = gateway(
      { invoice: { mayJoin: () => mayJoin() } },
      clients,
    );
    for (const client of clients) {
      await rooms.join(user(), client, { kind: 'invoice', key: 'i1' });
    }
    mayJoin = () => new Promise((resolve) => answers.push(resolve));
    rooms.recheck({ tenantId: null });
    await settled();
    expect(answers).toHaveLength(4);
    while (answers.length) {
      answers.shift()!(false);
      await settled();
    }
    for (const client of clients) {
      expect(client.rooms).toEqual(new Set(['own-id']));
    }
  });

  it('refuses a kind that is not one, and two providers of one kind', () => {
    expect(() =>
      gateway({ 'Bad:kind': { mayJoin: async () => true } }),
    ).toThrow(/no realtime room kind/);
    const rooms = new RealtimeRoomsGateway(
      {
        getProviders: () => [
          { instance: { mayJoin: async () => true } },
          { instance: { mayJoin: async () => true } },
        ],
        getMetadataByDecorator: () => 'invoice',
      } as unknown as DiscoveryService,
      {} as Tenancy,
    );
    expect(() => rooms.onModuleInit()).toThrow(/Two providers/);
  });
});
