import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { DrizzleModule } from '@nestjs/drizzle';
import { type LockClock, LocksModule } from '@nestjs/locks';
import { ScheduleModule } from '@nestjs/schedule';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { databaseConfig } from '../database/database.config.js';
import { poolLimits } from '../database/database.module.js';
import { queuesConfig, runsWorkers } from '../queues/queues.config.js';
import { locksConfig } from './locks.config.js';
import { DrizzleLockStore, RENEWALS } from './locks.store.js';

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Monotonic clock for `@nestjs/locks`: its default `systemClock` reads
 * wall-clock `Date.now()`, so an NTP or VM clock step can prematurely abort
 * a lease or extend one past PostgreSQL's expiry. `performance.now()` is
 * monotonic and matches every relative deadline calculation in the package.
 *
 * Its timers fire outside any trace: `@OnOneInstance()` renews its lease for as
 * long as the process is up, and every renewal would be a part of the trace of
 * the run that took it.
 */
export const monotonicClock: LockClock = {
  now: () => performance.now(),
  setTimeout(callback, ms, options) {
    const delay = Math.min(Math.max(0, ms), MAX_TIMEOUT_MS);
    const timer = setTimeout(context.bind(ROOT_CONTEXT, callback), delay);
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
    DrizzleModule.forRootAsync({
      name: RENEWALS,
      imports: [ConfigModule.forFeature(databaseConfig)],
      inject: [databaseConfig.KEY],
      useFactory: (config: ConfigType<typeof databaseConfig>) => {
        // Opened by the first renewal: a process that holds no lock for long has none.
        const pool = new Pool({
          ...poolLimits(config),
          connectionString: config.url,
          max: 1,
          application_name: `${config.applicationName}:locks`,
        });
        // A dropped idle connection is the pool's to replace, not a crash.
        pool.on('error', () => undefined);
        return { db: drizzle({ client: pool }) };
      },
    }),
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
