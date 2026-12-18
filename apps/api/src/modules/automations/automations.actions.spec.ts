import { ForbiddenException } from '@nestjs/common';
import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import type { RecordRegistration } from '../records/records.service.js';
import { SetFieldAction } from './automations.actions.js';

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
