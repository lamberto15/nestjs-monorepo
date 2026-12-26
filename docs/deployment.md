# Deployment

What a deployment needs. The repository builds an image and describes what
that image requires; the platform around it (an orchestrator, a proxy, backups,
monitoring) is the host's, and is not here. CI builds and scans the image,
`publish.yml` publishes the one CI passed, and nothing deploys it
([CI and the image](ci.md)).

## The image

`docker build -t app .` at the root builds the API and the web app into one
image, which runs as the unprivileged `node` user. One image, three commands:

```bash
docker run app                    # node dist/main: the HTTP API (default)
docker run app node dist/worker   # the queue and schedule worker
docker run app node dist/migrate  # the migrations, once per deploy
```

The web app is built into `/app/web` (`WEB_ROOT`) and served by the API from
its own origin: one image, one origin
([core/web](../apps/api/src/core/web/README.md)). `/app/.data` is the only
writable path (local files and the mail directory); mount a volume on it or
use S3 and an SMTP or mail API instead. The image's `HEALTHCHECK` calls
`/health/live` on `PORT`. A `worker` container serves its probes there too
(`/health/live` and `/health/ready`, nothing else), so the same check works
for it. An API and a worker on one host with one environment: set
`WORKER_HEALTH_PORT`, so the worker never takes the API's port while the
API restarts (`WORKER_HEALTH_HOST` narrows where its probes listen). Set `SECURITY_CONTACT` to publish `/.well-known/security.txt`. A
static page while the app is down (a deploy, an outage) is the host's: the
load balancer or proxy in front serves it; `APP_MODE=maintenance` covers a
running app.

The image carries `GIT_SHA`, its commit, which the observability backends
report as the release (`publish.yml` sets it; a local build leaves it empty).
Set `SERVICE_NAME` when you run it.

## Services

- **PostgreSQL 18 or later.** Development uses the `postgres` image of
  `compose.dev.yaml` (`pnpm services:up`).
- **Redis 7 or later.** Development uses the `redis` image of
  `compose.dev.yaml`. It holds the queues, rate limits, caches and
  the realtime fan-out (locks are PostgreSQL's)
  ([core/redis](../apps/api/src/core/redis/README.md)). `rediss://` turns TLS
  on, and `REDIS_SENTINELS` switches to Sentinel. It needs
  `maxmemory-policy noeviction` (Redis's own default, not every managed
  cache tier's): an evicting policy drops queued jobs, their deduplication
  ids and rate-limit counters with no error. The app warns at start when
  `INFO` reports another policy. **It must also keep its data on disk**
  (`appendonly yes`, or the managed service's persistence): queued mail,
  exports, imports and other jobs live only there until they run.
- **Files:** `STORAGE_DRIVER=local` writes under `/app/.data`; `s3` uses a
  bucket ([modules/storage](../apps/api/src/modules/storage/README.md)).
- **Mail:** `MAIL_TRANSPORT` defaults to `file`, which writes `.eml` files.
  A deployment sets `smtp` or a provider
  ([core/mail](../apps/api/src/core/mail/README.md)).
- **Gotenberg, optional.** A record's PDF is rendered by a Gotenberg
  container you run (`GOTENBERG_URL`; without it documents are off and
  everything else works). Its flags and network rules are in
  [modules/documents](../apps/api/src/modules/documents/README.md).

## Database roles and migrations

Three roles on one database
([core/database](../apps/api/src/core/database/README.md), "Roles"):

| Variable                   | Role                                                | Used by            |
| -------------------------- | --------------------------------------------------- | ------------------ |
| `DATABASE_URL`             | the app's: no superuser, no BYPASSRLS, owns nothing | API and worker     |
| `DATABASE_OWNER_URL`       | the owner: runs migrations, makes the other roles   | the migration only |
| `DATABASE_MAINTENANCE_URL` | BYPASSRLS, for work across every tenant             | workers only       |

A module may also declare a read-only role for an outside reader (a BI
tool, a reporting service) with SELECT on its views alone; the migration
makes it when its password variable is set
([core/database](../apps/api/src/core/database/README.md), "Outside
readers").

The migration makes the app role from its URL if it is missing. A superuser or
BYPASSRLS app role is refused at start. The maintenance role is made by an
owner that is a superuser or has BYPASSRLS itself (the admin of some managed
PostgreSQLs has); for another, a superuser makes it once by hand, as the error
says. The migration also makes `<owner role>_search`, which can't log in: the
word searches run as it. Outside
production the owner and maintenance URLs default to the development
database's; in production they have no default.

**Migrations.** `MIGRATE_ON_START` defaults to on outside production and off
in production. In production run `node dist/migrate` once per deploy, before
the new release starts. It takes an advisory lock, so a second run waits and
finds nothing to do. It needs `DATABASE_OWNER_URL` and `DATABASE_URL` (and
`DATABASE_MAINTENANCE_URL` for the maintenance role). Write migrations so the
previous release keeps working while they run.

**A managed PostgreSQL.** Its admin is the owner role: the migration makes the
rest, and leaves alone what the provider's extensions keep in `public`. Three
things to look at:

- **TLS that checks the server**: save the provider's CA certificate, and end
  each of the three URLs with
  `?sslmode=verify-full&sslrootcert=/path/to/ca.pem`.
- **`SHOW synchronous_commit`**: some providers turn it `off`. The server then
  answers before a save is on disk, and what people saved in the last half
  second is gone, with no error, when it crashes. Once the migration has made
  the roles, run as the owner `ALTER ROLE <role> SET synchronous_commit = on`
  for the app's and the maintenance role.
- **`max_connections`** is low on a small plan (25 on the smallest of some):
  see [More than one instance](#more-than-one-instance).

## What a production start needs

Set `NODE_ENV=production` (the image does). It turns off migrations at start,
makes logs JSON, keeps the strict browser headers, and falls back on missing
texts. A wrong value stops the start and names every variable at fault, never
its value ([core/config](../apps/api/src/core/config/README.md)). The full list
is [`apps/api/env.example`](../apps/api/env.example), generated from the
modules' `*.config.ts` files.

The ones a production deployment sets:

- `DATABASE_URL` (required), `DATABASE_OWNER_URL` for the migration,
  `DATABASE_MAINTENANCE_URL` for workers.
- `REDIS_URL`: it defaults to a local Redis, which a deployment replaces.
- `APP_URL` (the public origin) and, when the web app is elsewhere,
  `WEB_URL`: mail links and sign-in redirects use them
  ([core/http](../apps/api/src/core/http/README.md)).
- `DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS`: the app refuses to start when
  a module declares an encrypted column and the keys are missing, and a key
  shorter than 32 characters is refused ([core/encryption](../apps/api/src/core/encryption/README.md)).
  Both are secrets: `DATA_ENCRYPTION_KEYS_FILE` and `BLIND_INDEX_KEYS_FILE`
  take them from files (below).
- `MAIL_TRANSPORT` and its credentials, and `MAIL_FROM` (else
  `no-reply@example.com`); `STORAGE_DRIVER` with the bucket.
- `OPERATOR_TENANT` with `TENANCY=multi`: the slug of the operators' tenant
  (`operators`, say). Unset, nobody can use the operators' routes.
- `ADMIN_EMAIL` and `ADMIN_PASSWORD`, before the first start: else the first
  administrator is `admin@example.com` with a password written to the log.
- `APP_ROLE` per process (below).

Refused in production:

- `RATE_LIMIT_MULTIPLIER` above 1, and `CAPTCHA_PROVIDER=stub`, unless
  `APP_ENV=loadtest`.
- Passkeys with an RP ID of `localhost` or an address, or with origins that
  are not `https` (set `PASSKEY_RP_ID` and `PASSKEY_ORIGINS`, or `WEB_URL`).
  The RP ID cannot change once a credential exists.

Never in production, by their descriptions: `SSO_ALLOW_LOOPBACK`, the
webhooks' loopback switch and `APP_ATTEST_DEVELOPMENT`.

**Secrets as files.** A variable declared with `secret()` also takes
`<NAME>_FILE`, the path of a file holding the value (a Docker or Kubernetes
secret). Giving both is an error. `env.example` marks each such variable.
The logger masks them.

## Off until you turn them on

| Protection                         | Turn it on                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| Malware scan of uploads            | `MALWARE_SCANNER=clamav`, `CLAMAV_HOST`                                                             |
| Captcha on sign-in, sign-up, reset | `CAPTCHA_MODE=after-failures` (or `always`), `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`           |
| Required two-factor                | no variable: `PATCH /v1/access/auth-policy` (a tenant), `PUT /v1/access/auth-policy/platform` (all) |
| No reuse of old passwords          | `PASSWORD_HISTORY=<n>`                                                                              |
| Refuse when a check can't be made  | `PASSWORD_BREACH_ON_ERROR=reject`, `CAPTCHA_ON_ERROR=reject` (both default to `allow`)              |
| Trust only your proxy's client IP  | `TRUST_PROXY` (default: every private network)                                                      |
| SES: refuse SHA1-signed messages   | `SES_SNS_REQUIRE_SIGNATURE_V2=on`                                                                   |
| Fail jobs that forgot their tenant | `UNSCOPED_TENANT_READS=fail`                                                                        |

On by default, and worth knowing: the API sends
`Strict-Transport-Security: max-age=63072000; includeSubDomains`. A browser
that saw it over HTTPS refuses plain HTTP on that host **and every subdomain
of it** for two years. No variable changes it; a proxy can override the header.

## Health, metrics, observability

- `GET /health/ready` is readiness (`GET /health` is the same check): 200
  when the database, its pool and Redis answer, 503 when one does not and
  while the app shuts down. Point the load balancer and the orchestrator's
  readiness probe at it; the worker answers it too. Give the probe a few
  seconds and take an instance out after three failures: one that is only busy
  answers late, and a probe that gives up after a second takes out every
  instance at once.
  `GET /health/live` is liveness and asks nothing; `GET /health/version` is
  the commit being run (`GIT_SHA`). All are public, never
  rate limited and answer in maintenance
  ([core/health](../apps/api/src/core/health/README.md)).
- Metrics go out over OTLP, not a scrape route: with Nestrix on, to
  `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, else `OTEL_EXPORTER_OTLP_ENDPOINT`
  plus `/v1/metrics`. The Nestrix server (0.11.0 or later) stores them with
  `NESTRIX_METRICS=all` and charts them on its Metrics page; `on` keeps only
  its own runtime metrics. Alerts on them from Prometheus need an
  OpenTelemetry Collector (its Prometheus exporter keeps the names). With NestJS Observe on, they are not
  exported ([core/metrics](../apps/api/src/core/metrics/README.md)).
- Observability is off until a backend is configured, and has two:
  NestJS Observe (`OBSERVE_APP_KEY`, `OBSERVE_APP_SECRET`) or any
  OpenTelemetry endpoint such as the Nestrix server
  (`OTEL_EXPORTER_OTLP_ENDPOINT`)
  ([core/observability](../apps/api/src/core/observability/README.md)).
  The app only records and sends: the Nestrix server, its dashboard and
  its database are a service of their own, which every API and worker
  instance sends to and which is sized and scaled on its own, like
  PostgreSQL and Redis. Several apps can share one, each by its
  `SERVICE_NAME`. Reached over the internet, it takes a key
  (`OTEL_EXPORTER_OTLP_HEADERS`), and `OTEL_EXPORTER_OTLP_COMPRESSION=gzip`
  sends it a fraction of the bytes.
- Logs go to standard output, one JSON object per line, with secrets masked
  and the trace id when tracing is on
  ([core/logging](../apps/api/src/core/logging/README.md)).
- `APP_MODE` (or the `platform.mode` setting) puts the deployment in
  `read-only` or `maintenance`: requests are refused and queue workers and
  cron jobs pause. **It does not stop all writes:** running jobs, WebSocket
  messages, the outbox relay, workflows, webhook deliveries and the routes
  allowed in maintenance (sign-in, the operators') go on. For a still
  database (a restore), stop the API and the workers
  ([modules/mode](../apps/api/src/modules/mode/README.md)).

## Processes and shutdown

`APP_ROLE` says what a process runs: `api` serves HTTP only, `worker` runs
the queue workers and scheduled jobs, `all` does both (the default;
development and small deployments). `node dist/worker` sets `worker` itself.
In production run API and worker containers of the same image so a heavy job
never slows a request, and scale each on its own. `WORKER_QUEUES` lets a
worker take only some queues. A module may declare a role of its own for
long-running work of its own (a connector): `node dist/worker <role>` runs
it, with the worker's probes and nothing else
([core/queues](../apps/api/src/core/queues/README.md)). A role started with
the wrong entry point stops at start: `node dist/main` refuses `worker` and a
module's role, `node dist/worker` refuses `api` and `all`. See
[Background work](background-work.md).

On SIGTERM both processes shut down gracefully: `/health/ready` answers 503
from the signal on, so the load balancer stops sending traffic; the queue
workers finish the jobs they run (with `APP_ROLE=all` the server keeps
answering meanwhile); `SHUTDOWN_DRAIN_MS` (5 s) more passes; then the server
closes (open event streams end first) and the modules close what they hold
(Redis last). Keep the drain above the balancer's health-check interval
times its unhealthy threshold, and give the orchestrator a stop timeout
longer than the drain plus your longest job. Replace API instances one at a
time: the live connections of one that ends go to the others within seconds,
and each takes them 16 ms of a core, with what its page reads again.

Idle keep-alive connections stay open `KEEP_ALIVE_TIMEOUT_MS` (65 s), longer
than the load balancer's own idle timeout (AWS ALB 60 s): set it above the
balancer's if yours keeps them longer (Google's is 600 s), or the balancer
reuses a connection the app just closed and answers a 502.

**Files in a split deployment.** API and worker containers do not share a
disk: with `APP_ROLE` `api` or `worker`, the local storage driver refuses to
start unless `STORAGE_SHARED=on` says `STORAGE_ROOT` is a volume every
process mounts. Use S3 (`STORAGE_DRIVER=s3`) otherwise.

## How much it takes

Measured with a mix of work in which four requests in five only read, on 15 GB
of data: 2,000 tenants, one of them with a million records. The cores were
dedicated ones of 2026; on others, measure.

- **An API process** fills one core at about 280 requests a second. Plan for
  180 (95% answered within 40 ms), about 480 people at work at the same moment:
  from 230 on, one busy second makes everyone wait. Run one a core, at least
  two, and give each 2 GB of memory: it holds about half of that, and more
  while many files are uploaded at once.
- **One server for everything** (PostgreSQL, Redis, the API, a worker) will do
  to start with. While there was little data (1 GB), two cores and 4 GB served
  480 people at work at the same moment, and four cores and 8 GB, with two API
  processes, 960: 95% answered within 0.1 s. Shared cores were 1.4 to 6 times
  slower, each server differently.
- **PostgreSQL fills up first**: a request takes 6 ms of its core, so four
  cores answer about 550 requests a second, three or four API processes. More
  of them only wait for it.
- **A worker** needs little until there is work: 2 GB as well. In a second, one
  sends 200 mails or writes 20,000 rows of an export, 140 of an import or 4
  PDFs.
- **Redis** needs little: 35 MB after three hours of that mix. What grows is the
  finished jobs, kept for a week so people can see how theirs ended: an import
  or an export takes 23 KB, a bulk change of 1,000 records 45 KB.
- **Storage**: a new record takes about 5 KB of the database with its history
  and audit trail, a change 2.5 KB. Files come on top.
- **A billion entries of a journal**
  ([modules/journal](../apps/api/src/modules/journal/README.md)), a year of
  calls and messages about five million records, took 231 GB. PostgreSQL with
  6 shared cores and 16 GB answered 300 requests a second beside them, 132 of
  them new entries, 95% within 50 ms; 600 within 0.1 s, at 60% of its cores.
  The API filled up first: where half the requests write, and each comes from
  another person, plan for 100 a second a process.
- **Sign-ins**: a process checks 6 passwords a second, on purpose slowly. Up to
  20 more wait, 5 s at most; any beyond them get a 503 `server_busy` at once.
- **Traces** (Nestrix) add about a fifth to an API process's work, and 50 KB a
  request to the Nestrix server's disk:
  [core/observability](../apps/api/src/core/observability/README.md).

## More than one instance

Run several API instances and several workers freely. What they share:

- **Redis**, the same one: queues, the rate limit store
  (`RATE_LIMIT_STORE=redis`, the default) and the realtime fan-out.
  `memory` for the rate limits is for one instance and tests only.
- **The database.** Locks live here. Each process holds up to
  `DATABASE_POOL_MAX` connections (10), and a worker with
  `DATABASE_MAINTENANCE_URL` up to `DATABASE_MAINTENANCE_POOL_MAX` more (3)
  as the maintenance role: replicas times both must stay under PostgreSQL's
  `max_connections`. A pooler in front of it works in transaction mode
  (PgBouncer): point the API and the workers at it, and the migration at the
  server itself, as it holds a lock for its whole session. PgBouncer refuses a
  connection that brings its own timeouts, so it needs
  `ignore_startup_parameters = statement_timeout,idle_in_transaction_session_timeout`;
  set the two on the app's and the maintenance role instead
  (`ALTER ROLE … SET`).
- **Keys.** Secrets the app makes for itself (the access tokens' signing key,
  the cursor key, the idempotency and signed-URL keys, and others) are kept
  once in the database (`app_secrets`), so every instance reads the same
  ones ([core/secrets](../apps/api/src/core/secrets/README.md)); a value set
  in the environment wins. `DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS`
  must be identical everywhere. Set `JWT_SECRET` and `CURSOR_KEYS` yourself
  if you want to own and rotate them.
- **Files.** Use S3. Local files under `/app/.data` are per container.
- **Scheduled jobs** run on one instance at a time (`core/locks`), so more
  workers never run a job twice.
- **Realtime.** socket.io uses the Redis adapter, so an event reaches clients
  on every instance. The server takes WebSockets only (no long-polling), so
  the balancer needs no sticky sessions; it must pass WebSocket upgrades
  ([modules/realtime](../apps/api/src/modules/realtime/README.md)). The
  session cookie needs no stickiness: sessions are in the database.

Behind a proxy, the client address comes from `X-Forwarded-For`
([API conventions, "Rate limits"](api-conventions.md#rate-limits)). Set
`TRUST_PROXY` to the proxy's address or subnet: unset, any host on a private
network may name its own address, past rate limits and API clients'
allowlists.

## Changing the encryption keys

`DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS` are lists. The first key of a
list encrypts, every key in it opens. While a deploy rolls, instances with the
old list still run beside those with the new one, so a new key is known
everywhere before it is used. For each list (the commands are
[the operator CLI](#the-operator-cli)'s):

1. Make a key (`keys:generate`) and put it **last**: `old,new`. Deploy the API
   and the workers. Nothing is under it yet.
2. Once no instance without it runs, put it **first**: `new,old`. Deploy
   again. New values are under the new key.
3. Once that deploy is done too, wait for the rows to move (within the hour)
   or move them at once (`keys:reencrypt`).
4. When `keys:status` says it is up to date, remove the old key: `new`. A
   finished workflow needs the old one until it is deleted
   (`WORKFLOWS_RETENTION_DAYS`, 14 days), and so does a backup made before:
   keep the key with the backup.

A new key put first at once is one the running instances don't have: they fail
to read what the new ones write (a webhook's secret, a setting, the app's own
secrets), and one that restarts doesn't come up. Only a deployment that stops
every instance before it starts the new ones may skip step 1. What moves, and
what doesn't: [modules/encryption-admin](../apps/api/src/modules/encryption-admin/README.md).

## The operator CLI

`pnpm ops <command>` in development, and `node dist/cli <command>` in the
image, runs break-glass commands over the app's own services on a server that
holds its environment: create a tenant or first administrator, reset a
password, remove two-factor, manage queues and dead letters, run diagnostics,
generate and re-encrypt keys. Changing commands show what they will do and
ask first (`--yes` skips it). Writes are audited with the operator's OS user
and host. Commands: [src/cli](../apps/api/src/cli/README.md).

## Moving a tenant to its own server

A tenant of a shared server moves to a server of its own (the same image,
usually `TENANCY=single`) with the CLI: `tenant:export` on the source (it
freezes the tenant and writes an encrypted archive), `tenant:import` on the
target before its first start (it verifies everything), then `tenant:moved`
on the source. The steps: [moving-a-tenant](moving-a-tenant.md).

## What the host provides

This repository bundles no operations. The host brings:

- **HTTPS and certificates**, and any reverse proxy or load balancer in front.
  The API sends HSTS and expects to be served over HTTPS.
- **Backups** of PostgreSQL, the files and the key lists, and a tested restore
  (below).
- **Monitoring and alerting** on the exported metrics, the readiness probe
  and the observability backend. The outbox backlog (`GET /v1/ops/outbox`,
  `lagMs`) is the number to alert on.
- **Deploying and releasing**: pulling the image `publish.yml` published,
  running `node dist/migrate` before each release, and rolling the instances.
- **Secrets storage**: the values of the variables above.

## Backup and restore

Back up three things:

- **The database.**
- **The files:** the bucket, or `/app/.data`.
- **`DATA_ENCRYPTION_KEYS` and `BLIND_INDEX_KEYS`, kept apart from the dump.**
  Without them a restored database's encrypted values can't be read. Keep a
  retired key as long as you keep dumps made under it.

None of the app's three roles can dump: row-level security stops the owner,
and the app's and maintenance roles may not read every schema. Use a
superuser, a provider's snapshots, or a role of its own (made by a superuser):

```sql
CREATE ROLE backup LOGIN BYPASSRLS PASSWORD '…';
GRANT pg_read_all_data TO backup;
```

```bash
pg_dump -Fc -f app.dump 'postgres://backup:…@db:5432/app'
```

To restore, with the API and the workers stopped:

1. Make the roles of your three URLs, same names and passwords (a dump holds
   none): the owner `LOGIN CREATEROLE`, the app's `LOGIN`, maintenance
   `LOGIN BYPASSRLS`, and any outside reader's; then, as the owner,
   `CREATE ROLE <owner>_search`. Then `CREATE DATABASE app OWNER <owner>`.
2. `pg_restore -d 'postgres://<superuser>…/app' app.dump`
3. `node dist/migrate`
4. Start the app with the same key lists.
