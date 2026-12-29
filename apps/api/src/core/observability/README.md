# Observability

Traces, errors and logs for production, sent to NestJS Observe or to Nestrix (or any OpenTelemetry collector). It is off until you set a backend's variables.

## What it does

- **Two backends, chosen by configuration.** With both set, Observe exports to the OTLP endpoint and Nestrix stays off, so nothing is recorded twice.
- **NestJS Observe** (hosted): traces, runtime metrics, errors and logs of requests and jobs.
- **Nestrix** (self-hosted, `@nestrix-js/nestjs`): traces requests by route, database queries, outgoing calls, queue jobs, scheduled runs and outbox handlers, and with `NESTRIX_METHODS=on` each call of your own services, with runtime metrics, over OTLP/HTTP.
- **Not traced** (Nestrix): the health probes, and the web app's own pages and files while the API serves them (`WEB_ROOT`).
- **Logs beside traces** (Nestrix): every log line, already redacted, is kept with its trace and exported to `/v1/logs`.
- **Who made a request** (`TRACE_USERS`): the caller's id as `user.id`. Nestrix also gets `app.principal_kind` (`user`, `client`, `delegated`) and `tenant.id`. A job carries the tenant of the request that queued it.
- **Only ids:** never an address or a name. A delegated caller's id contains its subject. Observe gets the id alone.
- **Secrets:** error messages, stacks and log text go through the [log masking rules](../logging/README.md) before they leave, including shapes you declare.
- **Refused uploads:** a 401, 403 or 429 from the backend leaves the app running without telemetry. It is counted in `telemetry_rejected{target,status}` ([metrics](../metrics/README.md)).

## Use it

Set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET`, or `OTEL_EXPORTER_OTLP_ENDPOINT`. In development, `pnpm traces:up` runs the Nestrix server on http://localhost:4318 ([development](../../../../../docs/observability.md#traces-in-development)).

On the Nestrix server, set `NESTRIX_INDEXED_ATTRIBUTES=tenant.id,app.principal_kind` to filter traces by them (`compose.dev.yaml` does).

In your code, use the OpenTelemetry API, never a backend's SDK. The 5xx errors the API answers are reported for you. Report one you handled but still want seen:

```ts
import { reportError } from '../../core/observability/report-error.js';

reportError(error);
```

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SERVICE_NAME` | `api` | The service's name in traces and error reports. |
| `GIT_SHA` | none | The commit: the release in traces, and `GET /health/version`. |
| `APP_VERSION` | none | The app's version, for people: the release in traces becomes `1.2.3+<commit>`, and `GET /health/version` answers it. |
| `OBSERVE_APP_KEY` | none (Observe off) | NestJS Observe key. `_FILE` works. |
| `OBSERVE_APP_SECRET` | none | Its secret. `_FILE` works. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none (export off) | The Nestrix server or any collector. |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | The collector's credential, `name=value,name=value`. `_FILE` works. |
| `NESTRIX_SAMPLE_RATE` | all traces | Share of traces Nestrix sends, 0 to 1. Failed requests are always sent. |
| `NESTRIX_METHODS` | on outside production | `on`: a trace also shows each call of your own services. `off`: only requests, queries, outgoing calls, jobs, scheduled runs and outbox handlers. |
| `NESTRIX_PROFILER` | `off` | Lets an admin of the Nestrix server take a CPU profile of each process, from its **Profiler** tab. The endpoint must be that server, not a collector. |
| `TRACE_USERS` | `on` | Puts the caller's ids on traces. `off` keeps traces anonymous. |

## Limits

- **Cost when on:** an API process used 10 to 27 % more CPU per request on five routes (18 % over all), and 23 to 52 % (28 %) with `NESTRIX_METHODS=on`.
- **Sampling** (`0.1`) stores a tenth, and saves the app little CPU: each request is still recorded until it ends.
- **One Observe key without the other** stops the start.
- **Export queue:** up to 20,000 spans (some 400 requests) wait, four sends at a time. The rest are lost, the log warns `The export queue is full`, and `nestrix.export.dropped` counts them.
- **No spans** for Redis commands, method calls under 0.05 ms, or `BEGIN` and `COMMIT`, unless they failed.
- **Observe** has no method spans for mail transports and classes with locked jobs. Their outgoing calls are still traced.
- **Free text:** a secret with none of the masked shapes is sent as is. Never quote a secret in an error's text.

## How it works

- `instrument.ts` loads `.env` before Nest builds the app, so both backends' `instrument` options can read it.
- Redis spans are off because Nestrix's ioredis integration turns an unawaited failing command's crash into silence.
- Gaps found in Nestrix are filed and fixed at https://github.com/nestrix-js/nestrix/issues, not worked around here.
