import { setTimeout } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
  Optional,
} from '@nestjs/common';
import { BullRegistrar, QueueEventsHost, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { DiscoveryService } from '@nestjs/core';
import { isNotConnectionError, QueueBase, type Worker } from 'bullmq';
import { RedisService } from '../redis/redis.service.js';
import { ProcessRole } from './process-role.js';
import {
  applyQueueConcurrency,
  closeWhenRedisIsDown,
  closeWorkerWhenRedisIsDown,
} from './queues.js';
import {
  BUILT_IN_ROLES,
  consumesQueue,
  queuesConfig,
  runsWorkers,
  type QueuesSettings,
} from './queues.config.js';

/**
 * Starts the consumers (@Processor, @QueueEventsListener) only where the
 * process runs workers, and lets them stop on shutdown even when Redis is gone.
 * @nestjs/bullmq registers them in onModuleInit unless told not to
 * (manualRegistration, QueuesModule), so an api process creates none.
 */
@Injectable()
export class QueueWorkers implements OnModuleInit, BeforeApplicationShutdown {
  private readonly logger = new Logger('Queues');

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    @Inject(queuesConfig.KEY) private readonly settings: QueuesSettings,
    // Provided once some module registers a queue: without one there is nothing to start.
    @Optional() private readonly registrar?: BullRegistrar,
  ) {}

  onModuleInit() {
    this.assertKnownRole();
    for (const queue of this.clients().others) {
      closeWhenRedisIsDown(queue);
      this.logErrors(queue);
    }
    if (!runsWorkers(this.settings.role) || !this.registrar) {
      return;
    }
    this.registrar.register();
    const { workers } = this.clients();
    for (const worker of workers) {
      this.logErrors(worker);
      closeWorkerWhenRedisIsDown(
        worker,
        () => this.redis.ping(),
        (message) => this.logger.warn(message),
      );
    }
    applyQueueConcurrency(workers, (key) => this.config.get<string>(key));
    // Never started (QueueWorker), and closed, so its connections don't
    // count as a worker for the queue.
    const skipped = workers.filter(
      (worker) => !consumesQueue(worker.name, this.settings),
    );
    if (skipped.length > 0) {
      this.logger.log(
        `Left to another worker: ${skipped.map((worker) => worker.name).join(', ')}.`,
      );
      for (const worker of skipped) {
        worker.close().catch((error: unknown) => {
          this.logger.warn(`Closing ${worker.name}'s worker: ${String(error)}`);
        });
      }
    }
  }

  /**
   * The workers are closed in the first shutdown phase (@nestjs/bullmq's
   * onModuleDestroy), forced when Redis is gone (closeWorkerWhenRedisIsDown,
   * onModuleInit). The queues and queue-event listeners close last, with
   * Redis: when it doesn't answer a PING within 2 s they are disconnect()ed
   * here, so their reconnect loops don't keep the process alive.
   */
  async beforeApplicationShutdown() {
    const { others } = this.clients();
    if (others.length === 0 || (await this.redis.ping())) {
      return;
    }
    this.logger.warn(
      `Redis doesn't answer: dropping ${others.length} queue connections.`,
    );
    // The producers are also closed by BullModule's own shutdown, which only
    // survives a lost connection because of closeWhenRedisIsDown()
    // (onModuleInit): do not remove that wrapper.
    await Promise.race([
      Promise.allSettled(others.map((client) => client.disconnect())),
      setTimeout(2000, undefined, { ref: false }),
    ]);
  }

  /**
   * Without a listener BullMQ prints its errors itself, on many lines and past
   * the logger. A refused connection is RedisService's to tell, once.
   */
  private logErrors(client: QueueBase) {
    client.on('error', (error: Error) => {
      if (isNotConnectionError(error)) {
        this.logger.warn(`Queue ${client.name}: ${error.message}`);
      }
    });
  }

  /** APP_ROLE is built in or declared by a module of the app (`@ProcessRole()`): a typo never starts a process that runs nothing. */
  private assertKnownRole() {
    const declared = this.discovery
      .getProviders({ metadataKey: ProcessRole.KEY })
      .map((provider) =>
        this.discovery.getMetadataByDecorator(ProcessRole, provider),
      );
    const clash = declared.find((role) => BUILT_IN_ROLES.includes(role!));
    if (clash) {
      throw new Error(`@ProcessRole('${clash}') is a built-in role.`);
    }
    const known = [...BUILT_IN_ROLES, ...declared];
    if (!known.includes(this.settings.role)) {
      throw new Error(
        `Invalid environment:\nAPP_ROLE: "${this.settings.role}" is none of ${known.join(', ')} (a module declares a role with @ProcessRole()).`,
      );
    }
  }

  /** The running workers, and the queues and queue-event listeners. */
  private clients() {
    const workers: Worker[] = [];
    const others: QueueBase[] = [];
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance;
      if (instance instanceof WorkerHost && instance['_worker']) {
        workers.push(instance.worker);
      } else if (
        instance instanceof QueueEventsHost &&
        instance['_queueEvents']
      ) {
        others.push(instance.queueEvents);
      } else if (instance instanceof QueueBase) {
        others.push(instance);
      }
    }
    return { workers, others };
  }
}
