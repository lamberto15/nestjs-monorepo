import { ConfigModule, type ConfigType } from '@nestjs/config';
import {
  bullmqTelemetry,
  NestrixModule,
  nestrixInstrumentIf,
  type RedactHook,
} from '@nestrix-js/nestjs';
import { readEnv } from '../config/env.js';
import { logRedaction } from '../logging/redaction.js';
import { API_PATHS, webConfig } from '../web/web.config.js';
import {
  type ObservabilityEnv,
  nestrixEnabled,
  observabilityConfig,
  schema,
} from './observability.config.js';
import { recordTelemetryFailure } from './telemetry-health.js';
import { traceContext, traceUser } from './trace-user.js';

/**
 * Nestrix (@nestrix-js/nestjs): the self-hosted backend's own NestJS module.
 * On when `OTEL_EXPORTER_OTLP_ENDPOINT` is set and NestJS Observe is not
 * (`nestrixEnabled`): a span for every request (named by its route), for
 * the app's own controllers, services and processors (`nestrixInstrument()`
 * in main.ts and worker.ts; with `NESTRIX_METHODS=off`, only for the methods
 * that start work), for pg queries, outgoing calls and BullMQ jobs
 * (core/queues), exported over OTLP with runtime metrics. Off, it registers
 * nothing and loads no OpenTelemetry SDK.
 */

/** The `instrument` option of `NestFactory.create()` when Observe's isn't: method spans while Nestrix is on. */
export const nestrixInstrument = (env: ObservabilityEnv = readEnv(schema)) =>
  nestrixInstrumentIf(nestrixEnabled(env));

/**
 * BullMQ's `telemetry` option (core/queues): BullMQ's own spans for adding
 * and running a job, on the OpenTelemetry API (so Observe's provider gets
 * them too), with a failed job marked as an error and its result never
 * recorded.
 */
export const jobTelemetry = () => bullmqTelemetry();

/** An error's text on a span (the event that records it, the status that repeats it), masked as in the logs. */
const redactErrors: RedactHook = ({ events, status }) => {
  for (const { attributes } of events) {
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === 'string') {
        attributes[key] = logRedaction.redactText(value);
      }
    }
  }
  if (status.message) {
    status.message = logRedaction.redactText(status.message);
  }
};

/**
 * No trace worth keeping: the health probes of every few seconds, and the web
 * app's own pages and files when this process serves them (`WEB_ROOT`).
 */
export const isUntraced = (path: string, webRoot?: string) =>
  /^\/health(?:\/|$)/.test(path) ||
  (Boolean(webRoot) && (path.startsWith('/assets/') || !API_PATHS.test(path)));

/**
 * Nestrix reads the endpoint and the collector's credential itself
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` or its
 * `_FILE` secret) and keeps `code`, `state` and other secrets out of the
 * spans' URLs.
 */
export const nestrixModule = () =>
  NestrixModule.forRootAsync({
    imports: [
      ConfigModule.forFeature(observabilityConfig),
      ConfigModule.forFeature(webConfig),
    ],
    inject: [observabilityConfig.KEY, webConfig.KEY],
    useFactory: (
      config: ConfigType<typeof observabilityConfig>,
      web: ConfigType<typeof webConfig>,
    ) => ({
      // forRootAsync: when off, its providers are inert and the SDK is never loaded.
      enabled: config.nestrix,
      serviceName: config.serviceName,
      serviceVersion: config.release,
      // A collector that refuses the data (401, 403, 429) is counted in
      // telemetry_rejected (core/metrics), so an alert sees it.
      export: {
        profiler: config.nestrixProfiler,
        // Room for a server far away: a full process makes some 11,000 spans a
        // second, and the defaults (512 a send, 2,048 waiting) lose the first
        // of them at 150 ms and a third at 300 ms. Memory only while they wait.
        queue: { maxQueueSize: 20_000, maxExportBatchSize: 2_048 },
        onFailure: (failure) =>
          recordTelemetryFailure('otlp', failure.httpStatus ?? undefined),
      },
      // The caller (`user.id`) and its tenant on each trace, to filter by.
      ...(config.traceUsers && {
        user: traceUser,
        context: traceContext,
        // A job carries the tenant of the request that queued it (Nestrix's
        // tenant guide); the worker lists the same keys, as it builds this module.
        contextPropagation: { keys: ['tenant.id'] },
      }),
      redact: redactErrors,
      // The log lines, also exported over OTLP (/v1/logs): logHooks.emit.
      logs: { export: true },
      // The id this API gives a request (core/http/request-id.ts) is in its
      // response: recorded there too, the trace list finds the id an error
      // answer quotes (Nestrix records only the request's by default).
      http: { responseHeaders: ['x-request-id'] },
      ignore: { paths: [(path) => isUntraced(path, web.root)] },
      // Nothing to see in a call of microseconds, nor in a BEGIN or COMMIT:
      // half of a request's spans. The two classes are called around every query.
      // Off, scheduled methods, jobs and outbox handlers still start a trace.
      methods: config.nestrixMethods
        ? { exclude: ['MetricsService', 'Tenancy'], minDurationMs: 0.05 }
        : 'entry',
      integrations: { pg: { transactions: false } },
      // The dashboard is the Nestrix server's; this process keeps no copy.
      ui: false,
    }),
  });
