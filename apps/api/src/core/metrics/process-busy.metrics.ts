import { performance } from 'node:perf_hooks';
import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { MetricsService } from './metrics.service.js';

const WINDOW_MS = 60_000;
/** Busier than this over a minute: its busiest seconds have no room left, and requests or jobs wait. */
const ALMOST_FULL = 0.8;
/** Said again only after it had room: a process at the limit would repeat it each minute. */
const HAS_ROOM = 0.7;

/**
 * How much of its one core this process used over the last minute. Node runs
 * the application on one thread, so a process is full while the host's CPU
 * still looks idle: the cure is another process, not a larger host.
 */
@Injectable()
export class ProcessBusyMetrics implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Process');
  private timer?: NodeJS.Timeout;
  private last = performance.eventLoopUtilization();
  private busy = 0;
  private warned = false;

  constructor(private readonly metrics: MetricsService) {}

  onModuleInit() {
    this.metrics.collect(
      'process_busy_ratio',
      "Share of the last minute this process's event loop was busy, 0 to 1: at 1 it can do no more.",
      () => [{ value: this.busy }],
      '1',
    );
    // From here: the start itself (loading the modules) is no sign of load.
    this.last = performance.eventLoopUtilization();
    this.timer = setInterval(() => this.look(), WINDOW_MS).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private look() {
    const now = performance.eventLoopUtilization();
    this.busy = performance.eventLoopUtilization(now, this.last).utilization;
    this.last = now;
    if (!this.warned && this.busy >= ALMOST_FULL) {
      this.warned = true;
      this.logger.warn(
        `This process is almost full: busy ${Math.round(this.busy * 100)} % of the last minute. Run another beside it.`,
      );
    } else if (this.warned && this.busy < HAS_ROOM) {
      this.warned = false;
      this.logger.log('This process has room again.');
    }
  }
}
