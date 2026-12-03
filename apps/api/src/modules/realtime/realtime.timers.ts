import type { Socket } from 'socket.io';

/** setTimeout's longest delay (2^31 - 1 ms, about 24.8 days); a longer one is armed in steps. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * One pending timer per socket. socket.io has no expiry of its own for a
 * connection's credential ("Handling session expiration" in its how-to on
 * sessions): its way is a timer per socket. Each gateway keeps its own.
 */
export class SocketTimers {
  private readonly timers = new WeakMap<Socket, NodeJS.Timeout>();

  /** Runs `due` at `at` (epoch ms) for this socket, replacing what was pending for it. */
  schedule(client: Socket, at: number, due: () => void) {
    this.clear(client);
    const delay = at - Date.now();
    if (delay <= 0) {
      due();
      return;
    }
    const timer = setTimeout(
      () => {
        this.timers.delete(client);
        if (client.connected !== false) {
          this.schedule(client, at, due); // due now, or the next step of a long delay
        }
      },
      Math.min(delay, MAX_TIMER_MS),
    );
    // Never what keeps the process alive at shutdown.
    timer.unref();
    this.timers.set(client, timer);
  }

  /** A socket that ends, or has nothing left to time. */
  clear(client: Socket) {
    clearTimeout(this.timers.get(client));
    this.timers.delete(client);
  }
}
