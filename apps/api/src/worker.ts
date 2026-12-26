import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

/**
 * The worker process: the same app with APP_ROLE=worker, run as a plain
 * application context (no API routes). It runs the queue workers and the
 * scheduled jobs, and answers its probes, `/health/live` and `/health/ready`,
 * on PORT; API instances (APP_ROLE=api) run none of it, so a heavy
 * job never slows a request down, and each side scales on its own. With a
 * role a module declares (`@ProcessRole()`, core/queues), the process runs
 * that module's work instead, with the same probes.
 *
 *   node dist/worker
 *   node dist/worker <role>
 */
process.env.APP_ROLE = process.argv[2] ?? 'worker';
// Before the app: it loads .env, which the instrument below reads.
await import('./core/observability/instrument.js');
const { queuesConfig, servesHttp } =
  await import('./core/queues/queues.config.js');
const { role } = queuesConfig();
if (servesHttp(role)) {
  throw new Error(
    `APP_ROLE=${role} is an HTTP role; run \`node dist/main\` instead of \`node dist/worker\`.`,
  );
}
// After the role is set: AppModule is not loaded before this line.
const { AppModule } = await import('./app.module.js');
const { createLogger } = await import('./core/logging/logging.js');
const { observeInstrument } = await import('./core/observability/observe.js');
const { nestrixInstrument } = await import('./core/observability/nestrix.js');
const { httpConfig } = await import('./core/http/http.config.js');
const { healthConfig } = await import('./core/health/health.config.js');
const { serveWorkerHealth } = await import('./core/health/worker-health.js');

const app = await NestFactory.createApplicationContext(AppModule, {
  bufferLogs: true,
  instrument: observeInstrument() ?? nestrixInstrument(),
});
app.useLogger(createLogger());
// On SIGTERM the workers finish the jobs they run, then the modules close what they hold.
app.enableShutdownHooks();
const { port: apiPort } = app.get<ConfigType<typeof httpConfig>>(
  httpConfig.KEY,
  { strict: false },
);
const { workerPort, workerHost } = app.get<ConfigType<typeof healthConfig>>(
  healthConfig.KEY,
  { strict: false },
);
const port = workerPort ?? apiPort;
serveWorkerHealth(app, port, workerHost);
Logger.log(
  `Worker running, probes on ${workerHost ?? '*'}:${port}`,
  'Bootstrap',
);
