import { ForbiddenException } from '@nestjs/common';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import type { RecordRegistration } from '../records/records.service.js';
import { NotifyAction, SetFieldAction } from './automations.actions.js';

/** SetFieldAction's checks on stubs: no database. */
describe('SetFieldAction', () => {
  it('checks the field again on the locked row, as the planned one passed', async () => {
    const access = {
      forbiddenFields: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(['body']),
    };
    const authorization = { can: vi.fn().mockResolvedValue(true) };
    const locked = { id: 'r1', ownerId: 'user:u1', status: 'done' };
    const store = {
      update: vi.fn(
        (
          _by: unknown,
          _id: string,
          _values: unknown,
          { check }: { check: (row: unknown) => Promise<void> },
        ) => check(locked),
      ),
    };
    const record = {
      declaration: TEST_ITEM,
      feature: { policy: class {} },
      store,
    } as unknown as RecordRegistration;
    const planned = await new SetFieldAction(
      access as never,
      authorization as never,
    ).plan({
      record,
      principal: { kind: 'user', id: 'u1' } as UserPrincipal,
      row: { id: 'r1', ownerId: 'user:u1', status: 'draft' },
      params: { field: 'body', value: 'Escalated' },
      rule: { id: 'rule', name: 'Rule' },
    });
    expect(planned.allowed).toBe(true);
    await expect(planned.apply!()).rejects.toBeInstanceOf(ForbiddenException);
    expect(access.forbiddenFields).toHaveBeenLastCalledWith(
      expect.anything(),
      'update',
      'TestItem',
      { body: 'Escalated' },
      locked,
    );
  });
});

/** Whose fault a refusal is: only the rule's or its owner's disables a rule. */
describe('recordOnly', () => {
  it.each([true, false])(
    'is whether they may do it on another record: %s',
    async (another) => {
      const authorization = {
        can: (...[, , , row]: unknown[]) => Promise.resolve(!row && another),
      } as never;
      const context = {
        record: {
          declaration: TEST_ITEM,
          feature: { policy: class {} },
        } as unknown as RecordRegistration,
        principal: { kind: 'user', id: 'u1', tenantId: 't1' } as UserPrincipal,
        row: { id: 'r1', ownerId: 'user:u1' },
        rule: { id: 'rule', name: 'Rule' },
      };
      const access = { forbiddenFields: () => Promise.resolve([]) } as never;
      await expect(
        new SetFieldAction(access, authorization).plan({
          ...context,
          params: { field: 'body', value: 'Escalated' },
        }),
      ).resolves.toMatchObject({ reason: 'forbidden', recordOnly: another });
      const users = {
        inTenant: (id: string) => Promise.resolve({ kind: 'user', id }),
      } as never;
      await expect(
        new NotifyAction(authorization, users, {} as never).plan({
          ...context,
          params: { userIds: ['u2'] },
        }),
      ).resolves.toMatchObject({ reason: 'no_recipient', recordOnly: another });
    },
  );
});

/** NotifyAction's recipients on stubs: no database. */
describe('NotifyAction', () => {
  it("tells only the members the feature's policy lets read the record", async () => {
    const users = {
      inTenant: vi.fn(
        async (id: string) => ({ kind: 'user', id }) as UserPrincipal,
      ),
    };
    // The feature's policy reads more than the permissions: it refuses u2.
    const authorization = {
      can: vi.fn(
        async (_policy: unknown, _action: string, user: UserPrincipal) =>
          user.id !== 'u2',
      ),
    };
    const access = { can: vi.fn().mockResolvedValue(true) };
    const notifications = { notify: vi.fn() };
    const policy = class {};
    const row = { id: 'r1', ownerId: 'user:u1', title: 'Late' };
    const planned = await new NotifyAction(
      ...([
        authorization,
        users,
        notifications,
        access,
      ] as unknown as ConstructorParameters<typeof NotifyAction>),
    ).plan({
      record: {
        declaration: TEST_ITEM,
        feature: { policy },
      } as unknown as RecordRegistration,
      principal: { kind: 'user', id: 'u1', tenantId: 't1' } as UserPrincipal,
      row,
      params: { userIds: ['u1', 'u2'] },
      rule: { id: 'rule', name: 'Rule' },
    });
    await planned.apply!();
    expect(planned.detail).toBe('1 of 2');
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['user:u1'] }),
    );
    expect(authorization.can).toHaveBeenCalledWith(
      policy,
      'read',
      expect.objectContaining({ id: 'u1' }),
      row,
    );
  });
});
