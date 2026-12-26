import { setTimeout } from 'node:timers/promises';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { WebhookWorker } from '@nestjs/webhooks';

/**
 * Sends the next batch while the one before still waits for an answer.
 * Custom: the package's worker claims again only once every delivery of its
 * batch is answered or timed out, so one endpoint that never answers would
 * hold everybody's next deliveries. This loop runs beside it, through its
 * `runOnce()`: batch after batch while they deliver, one a second otherwise.
 * A batch ends within its lease (a minute), so at most sixty wait at a time,
 * and the worker's shutdown waits for them as for its own.
 */
@Injectable()
export class WebhookBatches implements OnApplicationBootstrap {
  constructor(private readonly worker: WebhookWorker) {}

  onApplicationBootstrap() {
    void this.run();
  }

  private async run() {
    const second = () => setTimeout(1000, undefined, { ref: false });
    // The worker has started by then, whichever start-up hook runs first.
    await second();
    while (this.worker.running) {
      const batch = await Promise.race([this.worker.runOnce(), second()]);
      if (batch && batch.delivered + batch.failed === 0) await second();
    }
  }
}
