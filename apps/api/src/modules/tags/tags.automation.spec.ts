import { TEST_ITEM } from '../../../test/fixtures/test-items/test-item.record.js';
import { AddTagAction } from './tags.automation.js';

/** AddTagAction's checks on stubs: no database. */
describe('AddTagAction', () => {
  it.each([true, false])(
    'refuses a record its owner may not change, and says whether they may another: %s',
    async (another) => {
      const action = new AddTagAction(
        {
          findOfSubject: () => Promise.resolve({ id: 't1', name: 'Urgent' }),
        } as never,
        {} as never,
        {} as never,
        {
          can: (...[, , , row]: unknown[]) => Promise.resolve(!row && another),
        } as never,
      );
      await expect(
        action.plan({
          record: { declaration: TEST_ITEM, feature: { policy: class {} } },
          principal: { kind: 'user', id: 'u1' },
          row: { id: 'r1' },
          params: { tagId: 't1' },
          rule: { id: 'rule', name: 'Rule' },
        } as never),
      ).resolves.toMatchObject({
        allowed: false,
        reason: 'forbidden',
        recordOnly: another,
      });
    },
  );
});
