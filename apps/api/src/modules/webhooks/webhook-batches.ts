import { setTimeout } from 'node:timers/promises';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { WebhookWorker } from '@nestjs/webhooks';
import { firstPage } from './webhooks.store.js';

/** The batches beside the first while there is a backlog. */
const HELPERS = 7;

const second = () => setTimeout(1000, undefined, { ref: false });

/**
 * Sends the next batches while the ones before still wait for an answer.
 * Custom: the package's worker claims again only once every delivery of its
 * batch is answered or timed out, so one endpoint that never answers would
 * hold everybody's next deliveries, and it sends an endpoint its own one
 * after the other, so one that takes 100 ms to answer would get ten a second.
 * This loop runs beside it, through its `runOnce()`: batch after batch while
 * they deliver, with others side by side, one a second otherwise. A batch
 * ends within its lease (a minute), and the worker's shutdown waits for them
 * as for its own.
 */
@Injectable()
export class WebhookBatches implements OnApplicationBootstrap {
  private helpers = 0;

  constructor(private readonly worker: WebhookWorker) {}

  onApplicationBootstrap() {
    void this.run();
  }

  private async run() {
    // The worker has started by then, whichever start-up hook runs first.
    await second();
    while (this.worker.running) {
      const batch = await Promise.race([this.worker.runOnce(), second()]);
      if (!batch || batch.delivered > 0) {
        while (this.helpers < HELPERS) void this.help();
      } else if (batch.failed === 0) await second();
    }
  }

  /** Batch after batch while they deliver within a second. */
  private async help() {
    this.helpers++;
    let batch;
    do {
      batch = await Promise.race([
        firstPage.run(true, () => this.worker.runOnce()),
        second(),
      ]);
    } while (batch && batch.delivered > 0 && this.worker.running);
    this.helpers--;
  }
}
