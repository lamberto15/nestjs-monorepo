# Metrics

Metrics on the OpenTelemetry API, exported over OTLP. There is no scrape route.

## What it does

- **With Nestrix on** ([observability](../observability/README.md)), metrics go to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT` plus `/v1/metrics`.
- **Storing them:** the Nestrix server (0.11.0 or later) needs `NESTRIX_METRICS=all`. `pnpm traces:up` sets it.
- **Prometheus:** use an OpenTelemetry Collector's exporter or remote write. The names below are kept.
- **With NestJS Observe on**, these metrics are not exported.
- **With neither**, they cost nothing.
- **Requests:** `http.server.active_requests`, and `deprecated_route_calls` by route pattern for `@Deprecated()` routes.
- **Database pool:** `db_pool_connections{state}`, `db_pool_max_connections`, `db_connection_acquire_duration_seconds`, `db_query_duration_seconds` by operation.
- **Database trouble:** `db_failures`, `db_last_failure_timestamp_seconds` and `db_incidents`. The causes are `database_busy` (no connection in time), `database_timeout` (cancelled statement) and `slow_query` (over 1 s, incidents only).
- **Health of telemetry:** `telemetry_rejected{target,status}` for refused uploads, `metric_read_failures{metric}` for failed gauge reads.
- **A full process:** `process_busy_ratio`, the share of the last minute this process was busy, 0 to 1. Node runs on one core, so a process can be full while the host is not. At 0.8 it also logs `This process is almost full`, with metrics on or off: run another beside it.
- **Heap limit:** `nodejs_heap_size_limit_bytes`.
- **From Nestrix itself:** `http.server.request.duration` (by method, route and status), CPU, memory, heap and event-loop delay.

## Use it

Inject `MetricsService`. The module is global.

```ts
import { MetricsService } from '../../core/metrics/metrics.service.js';

// zeros: series that start at 0, so an alert's increase() sees the first count
const paid = metrics.counter(
  'invoices_paid',
  { description: 'Invoices paid.' },
  [{}],
);
paid.add(1);

const amounts = metrics.histogram('invoice_total', {
  description: 'Invoice totals.',
});
amounts.record(120);

// read at each collection
metrics.collect('invoices_open', 'Open invoices.', async () => [
  { value: await this.invoices.countOpen() },
]);
```

In tests, call `recordMetrics()` from `apps/api/test/metrics.ts` before the app boots, then `read(name)`.

## Limits

- Name a counter without `_total`. The Prometheus translation adds it. A `_seconds` or `_bytes` name carries its unit.
- A gauge read that fails or takes over 2 s is logged and counted. The gauge keeps its last value, so alert on `metric_read_failures`.

## How it works

The OpenTelemetry API has no proxy meter provider, and Nestrix registers its provider shortly after boot. `MetricsService` remakes its instruments when the provider changes. It checks at each record, and every 5 s for gauges.
