import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout } from 'node:timers/promises';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { WebhookWorker } from '@nestjs/webhooks';
import { PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import { type FairWebhookStore, firstPage } from './webhooks.store.js';

/** The most batches beside the first: with two deliveries of an endpoint each, all that one may have at a time (webhooks.store.ts). */
const HELPERS = 31;

const second = () => setTimeout(1000, undefined, { ref: false });

/**
 * Sends the next batches while the ones before still wait for an answer.
 * Custom: the package's worker claims again only once every delivery of its
 * batch is answered or timed out, so one endpoint that never answers would
 * hold everybody's next deliveries, and it sends an endpoint its own one
 * after the other, so one that takes 100 ms to answer would get ten a second.
 * This loop runs beside it, through its `runOnce()`: batch after batch while
 * they deliver, with more and more side by side, one a second otherwise. What
 * is stored meanwhile gets a batch of its own at once. A batch
 * ends within its lease (a minute), and the worker's shutdown waits for them
 * as for its own.
 */
@Injectable()
export class WebhookBatches implements OnApplicationBootstrap {
  private helpers = 0;

  constructor(
    private readonly worker: WebhookWorker,
    @Inject(PostgresWebhookStore) private readonly store: FairWebhookStore,
  ) {}

  onApplicationBootstrap() {
    // In the context of the start, as the package's own loop: whoever stores a
    // delivery may be in a request, and a batch sends every tenant's.
    const apart = AsyncLocalStorage.snapshot();
    this.store.onStored = () => {
      if (this.worker.running) void apart(() => this.help());
    };
    void this.run();
  }

  private async run() {
    // The worker has started by then, whichever start-up hook runs first.
    await second();
    while (this.worker.running) {
      const batch = await Promise.race([this.worker.runOnce(), second()]);
      // Slower than a second: all of them at once. Else one, which calls the next while there is more.
      if (!batch) {
        while (this.helpers < HELPERS) void this.help();
      } else if (batch.delivered > 0) void this.help();
      else if (batch.failed === 0) await second();
    }
  }

  /** Batch after batch while they deliver within a second, each calling one more: as many as the backlog needs. */
  private async help() {
    if (this.helpers >= HELPERS) return;
    this.helpers++;
    let batch;
    do {
      batch = await Promise.race([
        firstPage.run(true, () => this.worker.runOnce()),
        second(),
      ]);
      if (batch && batch.delivered > 0) void this.help();
    } while (batch && batch.delivered > 0 && this.worker.running);
    this.helpers--;
  }
}
