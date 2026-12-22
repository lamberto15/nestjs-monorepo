import { ClsServiceManager } from 'nestjs-cls';
import type { Socket } from 'socket.io';

/** Of each gateway: 8 of the pool's connections at most (DATABASE_POOL_MAX, 10 by default), which requests share. */
const CHECKS_AT_ONCE = 4;

/**
 * Open sockets to check again: a few at a time (a large tenant's together
 * would take every database connection), and one that waits once, however many
 * changes ask for it meanwhile. Each check runs in a context of its own, not
 * the request's that made the change: what is read once per context (a
 * tenant's rules) is then read again. Each gateway keeps its own.
 */
export class SocketChecks {
  private readonly waiting = new Set<Socket>();
  private running = 0;

  constructor(private readonly check: (client: Socket) => Promise<void>) {}

  add(client: Socket) {
    this.waiting.add(client);
    if (this.running < CHECKS_AT_ONCE) {
      void this.work();
    }
  }

  private async work() {
    this.running += 1;
    try {
      // The loop also reaches what is added meanwhile: a socket asked for again during its check too.
      for (const client of this.waiting) {
        this.waiting.delete(client);
        await ClsServiceManager.getClsService().run(
          { ifNested: 'override' },
          () => this.check(client),
        );
      }
    } finally {
      this.running -= 1;
    }
  }
}
