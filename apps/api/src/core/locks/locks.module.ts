import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { type LockClock, LocksModule } from '@nestjs/locks';
import { ScheduleModule } from '@nestjs/schedule';
import { queuesConfig, runsWorkers } from '../queues/queues.config.js';
import { locksConfig } from './locks.config.js';
import { DrizzleLockStore } from './locks.store.js';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Monotonic clock for `@nestjs/locks`: its default `systemClock` reads
 * wall-clock `Date.now()`, so an NTP or VM clock step can prematurely abort
 * a lease or extend one past PostgreSQL's expiry. `performance.now()` is
 * monotonic and matches every relative deadline calculation in the package.
 */
export const monotonicClock: LockClock = {
  now: () => performance.now(),
  setTimeout(callback, ms, options) {
    const delay = Math.min(Math.max(0, ms), MAX_TIMEOUT_MS);
    const timer = setTimeout(callback, delay);
    if (!options?.ref) {
      timer.unref();
    }
    return timer;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * Distributed locks (@nestjs/locks, kept in PostgreSQL by DrizzleLockStore)
 * and the scheduler (@nestjs/schedule). A job is a method with `@Cron()` and
 * `@OnOneInstance({ key })`: the instances share the schedule and only one
 * runs each tick. Jobs fire only where the process runs workers (APP_ROLE
 * `worker` or `all`) and SCHEDULER is on; the SchedulerRegistry exists
 * everywhere.
 */
@Module({
  imports: [
    LocksModule.forRoot({ clock: monotonicClock }),
    ScheduleModule.forRootAsync({
      imports: [
        ConfigModule.forFeature(queuesConfig),
        ConfigModule.forFeature(locksConfig),
      ],
      inject: [queuesConfig.KEY, locksConfig.KEY],
      useFactory: (
        queues: ReturnType<typeof queuesConfig>,
        locks: ReturnType<typeof locksConfig>,
      ) => {
        const on = locks.scheduler && runsWorkers(queues.role);
        return { cronJobs: on, intervals: on, timeouts: on };
      },
    }),
  ],
  providers: [DrizzleLockStore],
})
export class SharedLocksModule {}
