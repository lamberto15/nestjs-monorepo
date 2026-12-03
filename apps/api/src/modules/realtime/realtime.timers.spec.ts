import type { Socket } from 'socket.io';
import { MAX_TIMER_MS, SocketTimers } from './realtime.timers.js';

describe('SocketTimers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a time past setTimeout’s longest delay in steps, and not once the socket is gone', () => {
    const timers = new SocketTimers();
    const client = { connected: true } as Socket;
    const due = vi.fn();
    timers.schedule(client, Date.now() + MAX_TIMER_MS + 1000, due);

    vi.advanceTimersByTime(MAX_TIMER_MS);
    expect(due).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(due).toHaveBeenCalledOnce();

    const gone = { connected: true } as Socket;
    const never = vi.fn();
    timers.schedule(gone, Date.now() + 1000, never);
    timers.clear(gone);
    vi.advanceTimersByTime(1000);
    expect(never).not.toHaveBeenCalled();
  });
});
