import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Injectable, Logger, Module } from '@nestjs/common';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { Queue } from 'bullmq';
import { bootModules } from '../../../test/boot.js';
import { DatabaseModule } from '../database/database.module.js';
import { QueuesModule } from '../queues/queues.module.js';
import { HealthModule } from './health.module.js';
import { ReadinessCheck } from './readiness.js';

/** A module's own process's check, down: asked only in that process. */
@ReadinessCheck({ name: 'connector', roles: ['connector'] })
@Injectable()
class ConnectorCheck {
  check() {
    return Promise.reject(new Error('the remote end is down'));
  }
}

@Module({ providers: [ConnectorCheck] })
class ConnectorModule {}

const SLOW_QUEUE = 'e2e-health-drain';
const slowJob = { started: false, finished: false, release: () => {} };

/** A job that runs until the test releases it: a long export at shutdown. */
@Processor(SLOW_QUEUE)
class SlowProcessor extends WorkerHost {
  async process() {
    slowJob.started = true;
    await new Promise<void>((resolve) => (slowJob.release = resolve));
    slowJob.finished = true;
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: SLOW_QUEUE })],
  providers: [SlowProcessor],
})
class SlowJobsModule {}

describe('health', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(DatabaseModule, HealthModule, ConnectorModule);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health is 200 when PostgreSQL answers', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      info: { database: { status: 'up' } },
    });
  });

  it('GET /health/ready is the same check', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      info: { database: { status: 'up' } },
    });
  });

  it('GET /health/live is 200 without asking the database', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', info: {} });
  });

  it('GET /health/version names the version and the commit being run, empty when unknown', async () => {
    // What the web app's user menu asks (apps/web, build-info.tsx).
    const version = async (of: NestNodeApplication) => {
      const response = await of.inject({
        method: 'GET',
        url: '/health/version',
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const sha = 'a'.repeat(40);
    vi.stubEnv('GIT_SHA', sha);
    vi.stubEnv('APP_VERSION', '1.2.3');
    const built = await bootModules(DatabaseModule, HealthModule).finally(() =>
      vi.unstubAllEnvs(),
    );
    try {
      expect(await version(built)).toEqual({ sha, version: '1.2.3' });
    } finally {
      await built.close();
    }
    vi.stubEnv('GIT_SHA', '');
    vi.stubEnv('APP_VERSION', '');
    const unknown = await bootModules(DatabaseModule, HealthModule).finally(
      () => vi.unstubAllEnvs(),
    );
    try {
      expect(await version(unknown)).toEqual({ sha: '', version: '' });
    } finally {
      await unknown.close();
    }
  });

  it("asks a role's check only in a process of that role", async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/health/ready' })).statusCode,
    ).toBe(200);
    process.env.APP_ROLE = 'connector';
    const connector = await bootModules(
      DatabaseModule,
      HealthModule,
      ConnectorModule,
    );
    delete process.env.APP_ROLE;
    try {
      const response = await connector.inject({
        method: 'GET',
        url: '/health/ready',
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { connector: { status: 'down' } },
        info: { database: { status: 'up' } },
      });
    } finally {
      await connector.close();
    }
  });

  it('turns readiness 503 as soon as the shutdown starts, before running jobs end (APP_ROLE=all)', async () => {
    Object.assign(process.env, {
      APP_ROLE: 'all',
      REDIS_PREFIX: `test-health-drain-${process.pid}`,
    });
    const both = await bootModules(
      DatabaseModule,
      QueuesModule,
      HealthModule,
      SlowJobsModule,
    ).finally(() => {
      delete process.env.APP_ROLE;
      delete process.env.REDIS_PREFIX;
    });
    const queue = both.get<Queue>(getQueueToken(SLOW_QUEUE));
    await queue.obliterate({ force: true });
    await queue.add('export', {});
    await vi.waitFor(() => expect(slowJob.started).toBe(true));
    const ready = () => both.inject({ method: 'GET', url: '/health/ready' });
    expect((await ready()).statusCode).toBe(200);

    const error = vi.spyOn(Logger.prototype, 'error');
    const closing = both.close();
    try {
      await vi.waitFor(async () =>
        expect((await ready()).statusCode).toBe(503),
      );
      expect(slowJob.finished).toBe(false);
      // Every deploy does this: no error of the app.
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      slowJob.release();
      await closing;
    }
    expect(slowJob.finished).toBe(true);
  });
});
