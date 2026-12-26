# Health checks

Readiness, liveness and version probes for load balancers and orchestrators, in the API and in the worker.

## What it does

- **Readiness:** 200 when every check passes, 503 with the failing checks when one does not. Each check has 2 seconds.
- **Liveness:** 200 while the process serves requests, even while it drains. It checks no dependency.
- **Version:** `{ "sha": "…", "version": "…" }` from `GIT_SHA` and `APP_VERSION`, each empty when unknown. The web app's user menu shows them beside its own `/version.json`.
- **Shutdown:** readiness answers 503 as soon as shutdown starts. This lasts while queue workers finish their jobs.
- **Drain:** after SIGTERM, readiness stays 503 for `SHUTDOWN_DRAIN_MS` before the server closes.
- **Open to probes:** the health routes are public, never rate limited or request-logged, and answer during maintenance.
- **Worker:** `node dist/worker` answers `/health/live` and `/health/ready` with the same checks, and nothing else.

The shipped checks are `database` and `redis`.

## Use it

Add a readiness check for a dependency your module owns. `check()` resolves when it answers and throws when it does not.

```ts
import { Injectable } from '@nestjs/common';
import {
  ReadinessCheck,
  type ReadinessIndicator,
} from '../../core/health/readiness.js';

@ReadinessCheck('billing')
@Injectable()
export class BillingCheck implements ReadinessIndicator {
  async check() {
    await this.client.ping(); // your dependency
  }
}
```

List it in your module's providers. To ask it only in some [process roles](../queues/README.md), write `@ReadinessCheck({ name: 'connector', roles: ['connector'] })`.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /health/ready` | Anyone | Readiness. |
| `GET /health` | Anyone | The same as `/health/ready`. |
| `GET /health/live` | Anyone | Liveness. |
| `GET /health/version` | Anyone | The version and the commit being run. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `SHUTDOWN_DRAIN_MS` | `5000` | Milliseconds readiness answers 503 before the app closes, at most 120000. |
| `WORKER_HEALTH_PORT` | `PORT` | Port of the worker's probes. |
| `WORKER_HEALTH_HOST` | every interface | Address the worker's probes listen on. `127.0.0.1` keeps them on the host. |

## Limits

- Keep `SHUTDOWN_DRAIN_MS` above your balancer's check interval times its unhealthy threshold.
- Set `WORKER_HEALTH_PORT` when the API and a worker share a host and environment. A worker then never takes the API's port during a restart.
- If the worker's port is taken, it logs a warning and runs without probes.
