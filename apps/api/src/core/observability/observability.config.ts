import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { readEnv } from '../config/env.js';
import { flag, optional, secret, withDefault } from '../config/env.helpers.js';

/**
 * Every backend is off until its variable is set. Read by the config below
 * and by `main.ts` and `worker.ts` through `observeInstrument()` and
 * `nestrixInstrument()`, before Nest builds anything.
 */
export const schema = z.object({
  SERVICE_NAME: withDefault('api').describe(
    "The service's name in traces and error reports.",
  ),
  GIT_SHA: optional().describe(
    "The commit being run (the image's build argument): the release in traces and error reports, and what GET /health/version answers.",
  ),
  APP_VERSION: optional().describe(
    "The app's version, for people (the image's build argument, from package.json): traces and error reports name the release `<version>+<commit>`, and GET /health/version answers it beside the commit.",
  ),
  NODE_ENV: optional(),
  OBSERVE_APP_KEY: secret(optional()).describe(
    "NestJS Observe (traces, metrics, errors, logs): on when both keys are set (your project's API keys page, or `npx @nestjs/observe link`).",
  ),
  OBSERVE_APP_SECRET: secret(optional()).describe(
    'The secret that goes with OBSERVE_APP_KEY.',
  ),
  OTEL_EXPORTER_OTLP_ENDPOINT: optional()
    .pipe(z.url().optional())
    .describe(
      'OpenTelemetry export (traces and metrics over OTLP/HTTP), for a self-hosted backend: the Nestrix server (http://nestrix-server:4318), or any collector. On when set: Nestrix (@nestrix-js/nestjs) traces the app and exports there. With NestJS Observe on too, Observe exports its traces there and Nestrix stays off.',
    ),
  OTEL_EXPORTER_OTLP_HEADERS: secret(optional()).describe(
    "The collector's credential, as `name=value,name=value`.",
  ),
  // Read by Nestrix itself, which refuses anything but a number from 0 to 1.
  NESTRIX_SAMPLE_RATE: optional().describe(
    'The share of requests whose trace Nestrix sends, 0 to 1 (0.1: a tenth). One that failed is always sent. Unset, all are. Less to store, not less work for the app.',
  ),
  NESTRIX_METHODS: optional()
    .pipe(z.enum(['on', 'off']).optional())
    .describe(
      "Whether a trace shows each call of the app's own services, beside its queries, outgoing calls and jobs. Unset: off with NODE_ENV=production, where it is most of what tracing costs a request, and on elsewhere. Turn it on while you look for what makes a request slow.",
    ),
  NESTRIX_PROFILER: flag('off').describe(
    'Lets an admin of the Nestrix server take a CPU profile of this process, from its Profiler tab. A capture pauses the process for tens of milliseconds. The endpoint must be the Nestrix server, not a collector.',
  ),
  TRACE_USERS: flag('on').describe(
    "Who made a request on its trace: the caller's id (Nestrix and Observe), and with Nestrix its kind and tenant. Personal data, as ids only: `off` keeps every trace anonymous.",
  ),
});

export type ObservabilityEnv = Partial<z.output<typeof schema>>;

export const observeConfigured = (env: ObservabilityEnv) =>
  Boolean(env.OBSERVE_APP_KEY && env.OBSERVE_APP_SECRET);

/**
 * Whether Nestrix traces the app: the endpoint is set and Observe is not.
 * Both hook Nest's requests and patch pg, so only one of them runs; with
 * both configured, Observe exports its own spans to the endpoint (observe.ts).
 */
export const nestrixEnabled = (env: ObservabilityEnv) =>
  Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT) && !observeConfigured(env);

/**
 * The release in traces and error reports: `1.2.3+3e546196e053` (SemVer's build
 * metadata), so two builds of one version stay apart, or the commit alone.
 */
const releaseOf = ({ APP_VERSION, GIT_SHA }: ObservabilityEnv) =>
  APP_VERSION && GIT_SHA
    ? `${APP_VERSION}+${GIT_SHA.slice(0, 12)}`
    : (APP_VERSION ?? GIT_SHA);

export const observabilityConfig = registerAs('observability', () => {
  const env = readEnv(schema);
  if (Boolean(env.OBSERVE_APP_KEY) !== Boolean(env.OBSERVE_APP_SECRET)) {
    // One key alone would leave Observe off without a word.
    throw new Error(
      'Invalid environment:\nOBSERVE_APP_KEY, OBSERVE_APP_SECRET: NestJS Observe needs both, or neither',
    );
  }
  return {
    serviceName: env.SERVICE_NAME,
    sha: env.GIT_SHA,
    version: env.APP_VERSION,
    release: releaseOf(env),
    environment: env.NODE_ENV,
    observeKey: env.OBSERVE_APP_KEY,
    observeSecret: env.OBSERVE_APP_SECRET,
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    nestrix: nestrixEnabled(env),
    nestrixMethods:
      (env.NESTRIX_METHODS ??
        (env.NODE_ENV === 'production' ? 'off' : 'on')) === 'on',
    nestrixProfiler: env.NESTRIX_PROFILER,
    traceUsers: env.TRACE_USERS,
  };
});
