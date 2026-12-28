import type { OutboxClaimRequest, OutboxMessage } from '@nestjs/outbox';
import { PostgresOutboxStore } from '@nestjs/outbox/postgres';

/**
 * The outbox's store, with one claim at a time from this process. All
 * workers' claims take turns under one lock of the database, and each waits
 * for its turn with a connection in hand: a second from here gets nothing
 * sooner, and takes the connection that would finish what was claimed. With
 * a long queue (claims of 100 take 30 ms) the batches of OutboxWake held six
 * of ten connections, the work claimed timed out for want of one, came back
 * to the queue, and the queue grew with every worker idle (load test of
 * 2026-12-28).
 */
export class OneClaimStore extends PostgresOutboxStore {
  private last: Promise<unknown> = Promise.resolve();

  override claim(request: OutboxClaimRequest): Promise<OutboxMessage[]> {
    const claim = this.last.then(() => super.claim(request));
    this.last = claim.catch(() => undefined);
    return claim;
  }
}
