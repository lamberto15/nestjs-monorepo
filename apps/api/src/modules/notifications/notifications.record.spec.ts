import type { RecordDeclaration } from '../records/record.js';
import { RecordNotices } from './notifications.record.js';
import { MAX_RECIPIENTS } from './notifications.service.js';

describe('RecordNotices', () => {
  const record = {
    subject: 'Invoice',
    noun: 'invoice',
    fields: { total: { kind: 'int' }, title: { kind: 'string' } },
  } as unknown as RecordDeclaration;
  const row = { id: 'r1', title: 'Acme', number: 'INV-7' } as never;
  const subscriptions = { readers: vi.fn() };
  const notifications = { notify: vi.fn() };
  const notices = new RecordNotices(
    subscriptions as never,
    notifications as never,
  );
  /** Whom each `readers()` answers with, by the field asked for (`record`: none). */
  const mayRead = (who: Record<string, string[]>) =>
    subscriptions.readers.mockImplementation(
      async (_subject, _row, keys: string[], field = 'record') =>
        keys.filter((key) => who[field]!.includes(key)),
    );
  const sent = async (to: string[], of = row) => {
    await notices.send(record, of, to, { type: 'x', data: { by: 'Ann' } });
    return notifications.notify.mock.calls.map(([{ to, data }]) => [
      data.title,
      to,
    ]);
  };

  beforeEach(() => void vi.resetAllMocks());

  it('names the record as far as each reader may read it, and tells nobody else', async () => {
    mayRead({
      title: ['a', 'b'],
      number: ['a', 'b', 'c'],
      record: ['a', 'b', 'c', 'd'],
    });
    expect(await sent(['a', 'b', 'c', 'd', 'lost-access'])).toEqual([
      ['Acme', ['a', 'b']],
      ['invoice INV-7', ['c']],
      ['invoice', ['d']],
    ]);
  });

  it('names one without a title by its number, or its type', async () => {
    mayRead({ number: ['a'], record: ['a', 'b'] });
    expect(
      await sent(['a', 'b'], {
        id: 'r1',
        title: null,
        number: 'INV-7',
      } as never),
    ).toEqual([
      ['invoice INV-7', ['a']],
      ['invoice', ['b']],
    ]);
  });

  it('tells any number of people, in groups under the notifications cap', async () => {
    const people = Array.from(
      { length: MAX_RECIPIENTS + 1 },
      (_, i) => `u${i}`,
    );
    mayRead({ title: people });
    const groups = await sent(people);
    expect(groups.map(([, to]) => to.length)).toEqual([MAX_RECIPIENTS, 1]);
    expect(groups.flatMap(([, to]) => to)).toEqual(people);
  });
});
