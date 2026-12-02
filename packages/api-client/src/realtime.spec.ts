import { describe, expect, it, vi } from 'vitest';
import { createRealtime, trimTrailingSlashes } from './realtime.js';

/** A socket of socket.io-client that answers `join` from `answers`, in order. */
const fake = vi.hoisted(() => {
  const handlers = new Map<string, () => void>();
  const asked: unknown[][] = [];
  const answers: boolean[] = [];
  return {
    handlers,
    asked,
    answers,
    socket: {
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      emitWithAck: (...args: unknown[]) => {
        asked.push(args);
        return Promise.resolve(
          args[0] === 'join' ? { joined: answers.shift() ?? true } : {},
        );
      },
    },
  };
});
vi.mock('socket.io-client', () => ({ io: () => fake.socket }));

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
