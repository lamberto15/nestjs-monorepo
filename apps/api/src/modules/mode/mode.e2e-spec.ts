import {
  BullModule,
  getQueueToken,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import {
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  Post,
} from '@nestjs/common';
import { Can } from '@nestjs/authorization';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { Cron, SchedulerRegistry } from '@nestjs/schedule';
import type { Queue } from 'bullmq';
import { accessModules, seededAdmin } from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { FeaturesModule } from '../features/features.module.js';
import { AllowInMaintenance } from '../../core/http/maintenance.js';
import { ModeModule } from './mode.module.js';
import { ModeService } from './mode.service.js';

vi.hoisted(() => {
  process.env.REDIS_PREFIX = `test-mode-${process.pid}-${Date.now()}`;
  process.env.OPERATOR_TENANT = 'ops';
  process.env.ADMIN_PASSWORD = 'correct horse battery staple';
  process.env.ADMIN_ONBOARDING = 'off';
});

@Controller('test-mode')
class TestModeController {
  @Get('read')
  @Can.Anyone()
  read() {
    return { ok: true };
  }

  @Post('read-by-post')
  @Can.Anyone()
  readByPost() {
    return { ok: true };
  }

  @Post('kept')
  @Can.Anyone()
  @AllowInMaintenance()
  kept() {
    return { ok: true };
  }
}

const SLOW_QUEUE = 'e2e-mode-slow';
const QUICK_QUEUE = 'e2e-mode-quick';
const YEARLY = 'e2e-mode-yearly';
const slow = { started: 0, release: () => {} };
/** The tenant scope each quick job ran in. */
const quickScopes: unknown[] = [];

/** A job that runs until the test releases it: a long export. */
@Processor(SLOW_QUEUE)
class SlowProcessor extends WorkerHost {
  async process() {
    slow.started += 1;
    await new Promise<void>((resolve) => (slow.release = resolve));
  }
}

@Processor(QUICK_QUEUE)
class QuickProcessor extends WorkerHost {
  process() {
    quickScopes.push(currentTenantScope());
    return Promise.resolve();
  }
}

@Injectable()
class YearlyJob {
  @Cron('0 0 1 1 *', { name: YEARLY })
  run() {}
}

@Module({
  imports: [
    BullModule.registerQueue({ name: SLOW_QUEUE }, { name: QUICK_QUEUE }),
  ],
  controllers: [TestModeController],
  providers: [SlowProcessor, QuickProcessor, YearlyJob],
})
class TestModeModule {}

const boot = () =>
  bootModules(
    ...accessModules(),
    MetricsModule,
    QueuesModule,
    ModeModule,
    FeaturesModule,
    TestModeModule,
  );

describe('deployment mode (e2e)', () => {
  let app: NestNodeApplication;
  let operators: Record<string, string>;
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers = operators,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });
  const setMode = (value: string) =>
    call('PUT', '/v1/settings/platform.mode/platform', { value });
  const endMode = () => call('DELETE', '/v1/settings/platform.mode/platform');
  /** The mode is read once a second at most, and at once after a change here. */
  const modeIs = (mode: string) =>
    vi.waitFor(() => expect(app.get(ModeService).current()).toBe(mode));
  const add = (queue: string) =>
    app.get<Queue>(getQueueToken(queue)).add('work', {});
  const waitFor = (check: () => unknown) =>
    vi.waitFor(check, { timeout: 15_000 });
  /** A job that is running, until `slow.release()`. */
  const slowJobRunning = async () => {
    const before = slow.started;
    await add(SLOW_QUEUE);
    await waitFor(() => expect(slow.started).toBe(before + 1));
  };
  const quickWorkerStopped = () =>
    waitFor(() =>
      expect(app.get(QuickProcessor).worker.isRunning()).toBe(false),
    );

  beforeAll(async () => {
    app = await boot();
    operators = (await seededAdmin(app)).headers;
  });
  beforeEach(() => {
    quickScopes.length = 0;
  });
  // Also after a test that failed: a job still running holds up the close.
  afterEach(() => slow.release());
  afterAll(async () => {
    await app?.close();
  });

  it("refuses writes while read-only, keeps the operators' and the allowed routes, and ends it again", async () => {
    expect((await call('POST', '/v1/test-mode/read-by-post')).statusCode).toBe(
      201,
    );
    expect((await call('GET', '/v1/features')).json()).toMatchObject({
      mode: 'normal',
    });

    expect((await setMode('read-only')).statusCode).toBe(200);
    await modeIs('read-only');
    expect((await call('GET', '/v1/test-mode/read')).statusCode).toBe(200);
    const refused = await call('POST', '/v1/test-mode/read-by-post');
    expect(refused.statusCode).toBe(503);
    expect(refused.json().code).toBe('read_only');
    expect(refused.headers['retry-after']).toBe('30');
    expect((await call('POST', '/v1/test-mode/kept')).statusCode).toBe(201);
    expect((await call('GET', '/v1/features')).json()).toMatchObject({
      mode: 'read-only',
    });

    // The operators can always end it (the platform routes are allowed).
    expect(
      (await call('DELETE', '/v1/settings/platform.mode/platform')).statusCode,
    ).toBe(204);
    await modeIs('normal');
    expect((await call('POST', '/v1/test-mode/read-by-post')).statusCode).toBe(
      201,
    );
  });

  it('answers 503 maintenance to everything but what is allowed', async () => {
    await setMode('maintenance');
    await modeIs('maintenance');
    const refused = await call('GET', '/v1/test-mode/read');
    expect(refused.statusCode).toBe(503);
    expect(refused.json().code).toBe('maintenance');
    expect((await call('POST', '/v1/test-mode/kept')).statusCode).toBe(201);
    expect((await call('GET', '/v1/features')).json()).toMatchObject({
      mode: 'maintenance',
    });
    expect(
      (await call('DELETE', '/v1/settings/platform.mode/platform')).statusCode,
    ).toBe(204);
    await modeIs('normal');
    expect((await call('GET', '/v1/test-mode/read')).statusCode).toBe(200);
  });

  it('stops the workers and cron jobs while read-only, and starts them again after it, outside the request that ended it', async () => {
    const cron = app.get(SchedulerRegistry).getCronJob(YEARLY);
    expect(cron.isActive).toBe(true);
    await setMode('read-only');
    await quickWorkerStopped();
    expect(cron.isActive).toBe(false);
    const job = await add(QUICK_QUEUE);
    expect(await job.getState()).toBe('waiting');

    await endMode();
    // Not in the operator's tenant, which every later job would keep.
    await waitFor(() => expect(quickScopes).toEqual([undefined]));
    expect(cron.isActive).toBe(true);
  });

  it('answers while a job is still running, and says that the workers have stopped once it ended', async () => {
    const log = vi.spyOn(Logger.prototype, 'log');
    const stopped = 'Mode read-only: the queue workers have stopped.';
    try {
      await slowJobRunning();
      await setMode('read-only');
      await quickWorkerStopped();
      expect((await call('GET', '/v1/test-mode/read')).statusCode).toBe(200);
      expect((await call('POST', '/v1/test-mode/kept')).statusCode).toBe(201);
      await app.get(ModeService).refresh();
      expect(log).not.toHaveBeenCalledWith(stopped);

      slow.release();
      await waitFor(async () => {
        await app.get(ModeService).refresh();
        expect(log).toHaveBeenCalledWith(stopped);
      });
    } finally {
      log.mockRestore();
      await endMode();
    }
  });

  it('starts every worker again when the mode ends before a running job does', async () => {
    await slowJobRunning();
    await setMode('read-only');
    await quickWorkerStopped();
    await endMode();

    await add(QUICK_QUEUE);
    await waitFor(() => expect(quickScopes).toEqual([undefined]));
    // The worker that never got to stop takes its next job too.
    slow.release();
    await slowJobRunning();
  });

  it('answers what is allowed in maintenance without asking for the mode', async () => {
    const get = vi
      .spyOn(app.get(ModeService), 'get')
      .mockReturnValue(new Promise(() => {}));
    try {
      expect((await call('POST', '/v1/test-mode/kept')).statusCode).toBe(201);
    } finally {
      get.mockRestore();
    }
  });

  it("is the operators' alone to set, and a value the setting does not take is refused", async () => {
    const bad = await setMode('sleeping');
    expect(bad.statusCode).toBe(400);
  });

  it('lets APP_MODE force the mode, which a stored value then cannot change', async () => {
    process.env.APP_MODE = 'read-only';
    const forced = await boot();
    try {
      const headers = (await seededAdmin(forced)).headers;
      const put = await forced.inject({
        method: 'PUT',
        url: '/v1/settings/platform.mode/platform',
        headers,
        payload: { value: 'normal' },
      });
      expect(put.statusCode).toBe(400);
      expect(put.json().code).toBe('setting_not_allowed');
      expect(forced.get(QuickProcessor).worker.isPaused()).toBe(true);
      const write = await forced.inject({
        method: 'POST',
        url: '/v1/test-mode/read-by-post',
        headers,
      });
      expect(write.json().code).toBe('read_only');
      expect(
        (
          await forced.inject({ method: 'GET', url: '/v1/features', headers })
        ).json(),
      ).toMatchObject({ mode: 'read-only' });
    } finally {
      delete process.env.APP_MODE;
      await forced.close();
    }
  });
});
