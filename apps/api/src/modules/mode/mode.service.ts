import { AsyncLocalStorage } from 'node:async_hooks';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { WorkerHost } from '@nestjs/bullmq';
import { DiscoveryService, ModuleRef } from '@nestjs/core';
import { SchedulerRegistry } from '@nestjs/schedule';
import type { Worker } from 'bullmq';
import { MaintenanceSource } from '../../core/http/maintenance.js';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import {
  queuesConfig,
  runsWorkers,
  type QueuesSettings,
} from '../../core/queues/queues.config.js';
import { SettingsService } from '../settings/settings.service.js';
import { modeConfig, type ModeSettings } from './mode.config.js';
import { APP_MODES, type AppMode, PLATFORM_MODE } from './mode.setting.js';

type CronJob = ReturnType<SchedulerRegistry['getCronJob']>;

/** How long a read of the mode is reused: the guard asks on every request. */
const CACHE_MS = 1_000;
/** How often a process looks again, with no request to ask it (workers). */
const POLL_MS = 5_000;

/**
 * The deployment's mode (`normal`, `read-only`, `maintenance`): `APP_MODE`
 * when the environment forces it, else the operators' `platform.mode`
 * setting. Kept for a second per instance and refreshed at once when the
 * platform values change (here, or on another instance through the settings
 * cache). A read that fails keeps the mode last known, never switching a mode
 * on or off by accident.
 *
 * Where workers run (APP_ROLE `worker` or `all`), a restricted mode also
 * pauses this process's queue workers (BullMQ's `Worker.pause()`: jobs wait
 * in Redis, running ones finish) and stops the cron jobs
 * (@nestjs/schedule's `CronJob.stop()`); `normal` resumes both. No request
 * waits for it. Custom: no package ties these to a mode of the app.
 */
@MaintenanceSource()
@Injectable()
export class ModeService
  implements MaintenanceSource, OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(ModeService.name);
  private mode: AppMode;
  private readAt = 0;
  private reading: Promise<AppMode> | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** The mode last logged, once it held: undefined until the first read. */
  private logged: AppMode | undefined;
  /** The workers and cron jobs this service stopped, to start again. */
  private readonly stopped = new Set<Worker | CronJob>();
  /** A worker started in the request that ended the mode would run every later job in its tenant. */
  private readonly outsideRequests = AsyncLocalStorage.snapshot();

  constructor(
    private readonly settings: SettingsService,
    @Inject(modeConfig.KEY) private readonly config: ModeSettings,
    @Inject(queuesConfig.KEY) private readonly queues: QueuesSettings,
    private readonly discovery: DiscoveryService,
    private readonly moduleRef: ModuleRef,
    private readonly metrics: MetricsService,
  ) {
    this.mode = config.forced ?? PLATFORM_MODE.default;
    // The environment's mode can't be overridden by a stored one.
    settings.restrict(PLATFORM_MODE, () =>
      config.forced
        ? `The mode is forced to "${config.forced}" by APP_MODE; unset it to change the mode here.`
        : undefined,
    );
    settings.onPlatformChange(() => {
      this.readAt = 0;
      void this.refresh();
    });
  }

  onModuleInit() {
    this.metrics.collect(
      'app_mode',
      'The deployment mode: 1 for the current one (normal, read-only, maintenance).',
      () =>
        APP_MODES.map((mode) => ({
          labels: { mode },
          value: mode === this.mode ? 1 : 0,
        })),
    );
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), POLL_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    clearInterval(this.timer);
  }

  /** The last known mode, without reading anything. */
  current(): AppMode {
    return this.mode;
  }

  /** The mode, read at most once a second. */
  async get(): Promise<AppMode> {
    if (Date.now() - this.readAt < CACHE_MS) {
      return this.mode;
    }
    return this.refresh();
  }

  /** For a realtime connection, which ModeGuard never sees. */
  async inMaintenance() {
    return (await this.get()) === 'maintenance';
  }

  /** Reads the mode now (one read at a time); the workers follow it on their own. */
  refresh(): Promise<AppMode> {
    this.reading ??= this.read().finally(() => (this.reading = undefined));
    return this.reading;
  }

  private async read(): Promise<AppMode> {
    try {
      this.mode =
        this.config.forced ?? (await this.settings.get(PLATFORM_MODE));
      this.readAt = Date.now();
    } catch (error) {
      // Keep the mode last known; ask again on the next request.
      this.logger.warn('Could not read the mode; keeping the last one.', {
        error: String(error),
      });
      return this.mode;
    }
    this.outsideRequests(() => this.apply(this.mode));
    return this.mode;
  }

  /**
   * The scheduler, where ScheduleModule is loaded (not with SCHEDULER=off).
   * Looked up, not injected: the module is registered conditionally
   * (core/locks) and may be absent.
   */
  private scheduler(): SchedulerRegistry | undefined {
    try {
      return this.moduleRef.get(SchedulerRegistry, { strict: false });
    } catch {
      return undefined;
    }
  }

  /** This process's queue workers (the consumers of @Processor classes). */
  private workers() {
    return this.discovery
      .getProviders()
      .map((wrapper) => wrapper.instance as unknown)
      .filter(
        (instance): instance is WorkerHost =>
          instance instanceof WorkerHost && instance['_worker'] !== undefined,
      )
      .map((host) => host.worker);
  }

  /**
   * Makes the workers and cron jobs follow the mode. It goes by what runs, on
   * every read, so one registered late is caught too, and waits for nothing:
   * a pause lasts as long as the jobs still running.
   */
  private apply(mode: AppMode) {
    if (!runsWorkers(this.queues.role)) {
      return;
    }
    const workers = this.workers();
    const jobs = [...(this.scheduler()?.getCronJobs().values() ?? [])];
    if (mode === 'normal') {
      for (const worker of workers) {
        if (this.stopped.delete(worker)) {
          void this.attempt(mode, () => worker.resume());
        }
      }
      for (const job of jobs) {
        if (this.stopped.delete(job)) {
          void this.attempt(mode, () => job.start());
        }
      }
    } else {
      for (const worker of workers) {
        // Not a closing one: a pause would open its connection again.
        if (worker.isRunning() && !worker.isPaused() && !worker.closing) {
          this.stopped.add(worker);
          void this.attempt(mode, () => worker.pause());
        }
      }
      for (const job of jobs) {
        if (job.isActive) {
          this.stopped.add(job);
          void this.attempt(mode, () => job.stop());
        }
      }
      if (workers.some((worker) => worker.isRunning())) {
        return; // Logged once it is true.
      }
    }
    if (this.logged !== mode) {
      this.logged = mode;
      this.logger.log(
        mode === 'normal'
          ? 'Mode normal.'
          : `Mode ${mode}: the queue workers have stopped.`,
      );
    }
  }

  /** One step of apply(): what fails is logged and stops no other step. */
  private async attempt(mode: AppMode, step: () => unknown) {
    try {
      await step();
    } catch (error) {
      this.logger.warn(`Could not apply the mode ${mode}.`, {
        error: String(error),
      });
    }
  }
}
