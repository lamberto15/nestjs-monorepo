# Observability

What the app reports about itself, and where to send it: logs, traces, metrics and health.

## Logs

In production, one JSON object per line on standard output, with the request id, and the trace id when tracing is on. Secrets are masked. Collect them as your platform does ([core/logging](../apps/api/src/core/logging/README.md)).

## Traces and errors

Off until you choose where they go:

| Backend | Set |
| --- | --- |
| Any OpenTelemetry endpoint: Nestrix (open source, self-hosted), or a collector | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| NestJS Observe (hosted) | `OBSERVE_APP_KEY`, `OBSERVE_APP_SECRET` |

A trace shows where a request spent its time: its queries, its outgoing calls and the jobs it queued. Traces carry ids only, never a name or an address.

For a collector across the internet, add its credential in `OTEL_EXPORTER_OTLP_HEADERS`. Nestrix compresses what leaves the machine; for a collector that does not take gzip, set `OTEL_EXPORTER_OTLP_COMPRESSION=none`.

**Which of your services took the time?** In production a trace shows the request, its queries, outgoing calls and jobs, not each call of your own services. Set `NESTRIX_METHODS=on` while you look for something slow: it is on in development.

**What it costs:** with Nestrix, a tenth to a quarter more CPU per request. With `NESTRIX_METHODS=on`, a quarter to a half. `NESTRIX_SAMPLE_RATE=0.1` stores a tenth on its server, and saves the app little. Failed requests are always sent.

**CPU profiles:** set `NESTRIX_PROFILER=on`, and an admin of the Nestrix server can record what a running process spends its CPU on, from the **Profiler** tab. Off by default: a capture pauses the process for tens of milliseconds.

### Traces in development

```bash
pnpm traces:up
```

Add `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` to `apps/api/.env` and restart `pnpm dev`. Open http://localhost:4318 and sign in with `nestrix-dev-password`. **Overview** says what to fix first. **Requests** shows each one's queries. What the other pages show: [Nestrix's dashboard tour](https://nestrix-js.github.io/nestrix/guide/dashboard-tour).

To stop it: `docker compose -f compose.dev.yaml --profile traces stop nestrix`.

## Metrics

They leave over OTLP, to the same endpoint. There is no scrape route: for Prometheus, put an OpenTelemetry Collector between. A Nestrix server stores them with `NESTRIX_METRICS=all`. With NestJS Observe they are not exported.

The ones to alert on:

| Metric | Means |
| --- | --- |
| `outbox_lag_seconds` | Background work is behind. The first sign of a stuck worker. |
| `db_failures` | Queries that found no connection, or took too long |
| `http.server.request.duration` | Slow or failing routes |
| `process_busy_ratio` | A process is almost full at 0.8: run another beside it |
| `telemetry_rejected` | The backend refuses what the app sends |

All of them, and how to add yours: [core/metrics](../apps/api/src/core/metrics/README.md).

## Health

`/health/ready` for the balancer, `/health/live` for the process ([health checks](deployment.md#health-checks)).

## Without a backend

Operators see queues, failed jobs, dead letters, workflows and integrations in the app, under **Platform**, and with `pnpm ops diagnostics` ([modules/ops](../apps/api/src/modules/ops/README.md)).

## Next

[core/observability](../apps/api/src/core/observability/README.md): every setting, sampling and limits.
