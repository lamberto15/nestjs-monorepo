# core/health

`GET /health/ready` (readiness; `GET /health` is the same check) and `GET /health/live` (liveness) for load balancers and orchestrators, and `GET /health/version` (the commit being run). All are public, never rate limited, never logged, and answer while the app is in maintenance.

- **Readiness:** 200 when every readiness check answers, 503 (with the failing checks) when one does not, and from the start of the shutdown: while the queue workers finish their running jobs, then `SHUTDOWN_DRAIN_MS` after a SIGTERM (`TerminusModule`'s `gracefulShutdownTimeoutMs`), so the load balancer stops sending requests before the server closes. Each check has a 2 s timeout.
- **The worker** (`node dist/worker`, no HTTP server of its own) answers `/health/live` and `/health/ready` on `WORKER_HEALTH_PORT` (`PORT` when unset) and `WORKER_HEALTH_HOST` (every interface when unset) with the same checks (`worker-health.ts`), and nothing else. Set `WORKER_HEALTH_PORT` when the API and a worker share a host and an environment, so a worker never takes the API's port while the API restarts; `WORKER_HEALTH_HOST=127.0.0.1` keeps the probes on the host.
- **Liveness:** 200 while the process serves requests; it asks nothing.
- **Version:** `{ "sha": "…" }` from `GIT_SHA`, which the image is built with (empty when it was not), as the web app's own `/version.json`. The user menu shows both.
- **A module adds a check** by marking a provider `@ReadinessCheck('name')` and implementing `ReadinessIndicator.check()` (resolve when the dependency answers, throw when not); the controller finds it through discovery. Today: `database`, `redis`. `@ReadinessCheck({ name, roles: ['connector'] })` is asked only in processes of those APP_ROLE values: a module's process role (core/queues), started with `node dist/worker <role>`, answers the worker's probes with it.

## Variables (`health.config.ts`)

SHUTDOWN_DRAIN_MS (5000), WORKER_HEALTH_PORT (`PORT` when unset), WORKER_HEALTH_HOST (every interface when unset).

Always there: core is never removed ([apps/api/AGENTS.md](../../../AGENTS.md), "Folders").
