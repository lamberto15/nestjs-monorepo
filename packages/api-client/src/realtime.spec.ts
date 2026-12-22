import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealtime, trimTrailingSlashes } from './realtime.js';

type Answer = (error: Error | null, answer?: unknown) => void;

/**
 * A socket of socket.io-client that answers from `answers`, in order. `none`:
 * the API refused the message, so only a `timeout()` or a lost connection
 * (`close()`) ends the wait, as in socket.io.
 */
const fake = vi.hoisted(() => {
  const handlers = new Map<string, () => void>();
  const asked: unknown[][] = [];
  const answers: (boolean | 'none')[] = [];
  const waiting = new Set<Answer>();
  const sender = (ms?: number) => {
    const emit = (...args: unknown[]) => {
      const answer = args.pop() as Answer;
      asked.push(args);
      const given = answers.shift() ?? true;
      if (given !== 'none') {
        answer(null, args[0] === 'join' ? { joined: given } : {});
        return;
      }
      const end: Answer = (error) => {
        clearTimeout(timer);
        waiting.delete(end);
        answer(error);
      };
      const timer =
        ms && setTimeout(() => end(new Error('operation has timed out')), ms);
      waiting.add(end);
    };
    const emitWithAck = (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        emit(...args, (error: Error | null, answer: unknown) =>
          error ? reject(error) : resolve(answer),
        );
      });
    return { emit, emitWithAck };
  };
  return {
    handlers,
    asked,
    answers,
    socket: {
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      timeout: sender,
      ...sender(),
      close: () => {
        for (const end of waiting)
          end(new Error('socket has been disconnected'));
      },
    },
  };
});
vi.mock('socket.io-client', () => ({ io: () => fake.socket }));
beforeEach(() => {
  fake.asked.length = 0;
  fake.answers.length = 0;
});

describe('createRealtime and a message the API refuses for now', () => {
  const room = { kind: 'invoice', key: 'i1' };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for its room again until the API answers, once a minute at most', async () => {
    const realtime = createRealtime({ url: 'https://api.example.com' });
    fake.answers.push('none', 'none', true);
    const joined = realtime.join(room);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.asked).toEqual([['join', room]]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fake.asked).toEqual([
      ['join', room],
      ['join', room],
      ['join', room],
    ]);
    expect(await joined).toBe(true);
  });

  it('asks once when the connection is back, and no more once the room is left or the client closed', async () => {
    const realtime = createRealtime({ url: 'https://api.example.com' });
    const other = { kind: 'invoice', key: 'i2' };
    fake.answers.push(true, 'none', 'none');
    await realtime.join(other);
    const joined = realtime.join(room);
    fake.asked.length = 0;
    fake.socket.close();
    await vi.advanceTimersByTimeAsync(0);
    fake.handlers.get('connect')!();
    expect(fake.asked).toEqual([
      ['join', room],
      ['join', other],
    ]);

    fake.asked.length = 0;
    await realtime.leave(room);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await joined).toBe(false);
    fake.answers.push('none');
    void realtime.join(other);
    realtime.close();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fake.asked).toEqual([
      ['leave', room],
      ['join', other],
    ]);
  });

  it('ends the wait of whoami and leave', async () => {
    const realtime = createRealtime({ url: 'https://api.example.com' });
    const ended = vi.fn();
    fake.answers.push('none', 'none');
    realtime.whoami().catch((error: Error) => ended(error.message));
    void realtime.leave(room).then(() => ended('left'));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ended.mock.calls).toEqual([['operation has timed out'], ['left']]);
  });
});

describe('createRealtime rooms', () => {
  it('asks again for the rooms it joined on each connection, not those refused or left', async () => {
    const realtime = createRealtime({ url: 'https://api.example.com' });
    fake.answers.push(true, false, true);
    expect(await realtime.join({ kind: 'invoice', key: 'i1' })).toBe(true);
    expect(await realtime.join({ kind: 'invoice', key: 'i2' })).toBe(false);
    expect(await realtime.join({ kind: 'invoice', key: 'i3' })).toBe(true);
    await realtime.leave({ kind: 'invoice', key: 'i3' });
    fake.asked.length = 0;
    fake.handlers.get('connect')!();
    await Promise.resolve();
    expect(fake.asked).toEqual([['join', { kind: 'invoice', key: 'i1' }]]);
  });
});

describe('trimTrailingSlashes', () => {
  it('drops every trailing slash and nothing else', () => {
    expect(trimTrailingSlashes('https://api.example.com')).toBe(
      'https://api.example.com',
    );
    expect(trimTrailingSlashes('https://api.example.com/')).toBe(
      'https://api.example.com',
    );
    expect(trimTrailingSlashes('https://api.example.com/v1///')).toBe(
      'https://api.example.com/v1',
    );
    expect(trimTrailingSlashes('/')).toBe('');
    expect(trimTrailingSlashes('')).toBe('');
  });

  it('stays linear on a URL made of slashes', () => {
    const slashes = '/'.repeat(1_000_000);
    const started = performance.now();
    expect(trimTrailingSlashes(`https://api.example.com${slashes}`)).toBe(
      'https://api.example.com',
    );
    // The regex it replaces (/\/+$/) is quadratic here: seconds, not milliseconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
