import { BullModule, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import { recordMetrics } from '../../../test/metrics.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { ProcessRole } from './process-role.js';
import { QueuesModule } from './queues.module.js';

const QUEUE = 'e2e-jobs';
const handled: string[] = [];

@Processor(QUEUE)
class TestProcessor extends WorkerHost {
  process(job: Job<{ id: string }>) {
    handled.push(job.data.id);
    return Promise.resolve();
  }
}

/** What a feature module does: its own queue, its own processor. */
@Module({
  imports: [BullModule.registerQueue({ name: QUEUE })],
  providers: [TestProcessor],
})
class TestJobsModule {}

/** A module's own process role: its provider runs the module's work there. */
@ProcessRole('connector')
@Injectable()
class TestConnector {}

@Module({ providers: [TestConnector] })
class TestConnectorModule {}

describe('queues', () => {
  const prefix = `test-queues-${process.pid}`;

  beforeEach(() => {
    handled.length = 0;
    process.env.REDIS_PREFIX = prefix;
  });

  afterEach(() => {
    delete process.env.APP_ROLE;
    delete process.env.WORKER_QUEUES_EXCLUDE;
    delete process.env.REDIS_PREFIX;
  });

  async function start() {
    const moduleRef = await Test.createTestingModule({
      imports: [
        QueuesModule,
        MetricsModule,
        TestJobsModule,
        TestConnectorModule,
      ],
    }).compile();
    await moduleRef.init();
    const queue = moduleRef.get<Queue>(`BullQueue_${QUEUE}`);
    await queue.obliterate({ force: true });
    return { moduleRef, queue };
  }

  it("runs a job on the module's own queue, with the shared defaults", async () => {
    process.env.APP_ROLE = 'all';
    const { moduleRef, queue } = await start();
    try {
      const job = await queue.add('work', { id: 'a' });
      expect(job.opts).toMatchObject({
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      });
      await vi.waitFor(() => expect(handled).toEqual(['a']), { timeout: 5000 });
      expect(queue.opts.prefix).toBe(`${prefix}:bull`);
    } finally {
      await queue.obliterate({ force: true });
      await moduleRef.close();
    }
  });

  it('only produces in an api process: the processor never runs', async () => {
    process.env.APP_ROLE = 'api';
    const { moduleRef, queue } = await start();
    try {
      await queue.add('work', { id: 'b' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(handled).toEqual([]);
      expect(await queue.getWaitingCount()).toBe(1);
    } finally {
      await queue.obliterate({ force: true });
      await moduleRef.close();
    }
  });

  it('leaves a queue to another worker when WORKER_QUEUES_EXCLUDE names it', async () => {
    process.env.APP_ROLE = 'worker';
    process.env.WORKER_QUEUES_EXCLUDE = QUEUE;
    const recorded = recordMetrics();
    const { moduleRef, queue } = await start();
    try {
      await queue.add('work', { id: 'c' });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(handled).toEqual([]);
      expect(await queue.getWaitingCount()).toBe(1);
      // The job nobody takes shows as the queue's oldest waiting one.
      const waited = await recorded.read('queue_oldest_waiting_seconds');
      const ours = waited.find((point) => point.attributes.queue === QUEUE);
      expect(ours!.value).toBeGreaterThanOrEqual(1);
    } finally {
      await queue.obliterate({ force: true });
      await moduleRef.close();
      await recorded.stop();
    }
  });

  it("runs no queue worker in a module's process role", async () => {
    process.env.APP_ROLE = 'connector';
    const { moduleRef, queue } = await start();
    try {
      await queue.add('work', { id: 'd' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(handled).toEqual([]);
    } finally {
      await queue.obliterate({ force: true });
      await moduleRef.close();
    }
  });

  it('refuses to start as a role no module declares', async () => {
    process.env.APP_ROLE = 'conector';
    await expect(start()).rejects.toThrow(
      /APP_ROLE: "conector" is none of all, api, worker, connector/,
    );
  });
});
