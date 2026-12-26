# Deployment

How to run it on servers: the image, the services, the settings and the order of a deploy. The repository builds the image. The platform around it (an orchestrator, a proxy, backups, monitoring) is yours.

## The image

```bash
docker build -t app .
```

One image holds the API and the web app, and runs as an unprivileged user. It has three commands:

```bash
docker run app                    # the API and the web app (the default)
docker run app node dist/worker   # queues and scheduled jobs
docker run app node dist/migrate  # the migrations, once per deploy
```

Or let CI publish it: after each push to `main` that passes, `publish.yml` pushes `ghcr.io/<owner>/<repo>:sha-<commit>` ([CI](ci.md)).

`/app/.data` is the only path it writes to. Mount a volume there, or use S3 for files and a mail service for mail.

## What runs

```mermaid
flowchart TD
  U["People, API clients"] -->|"HTTPS"| X["Your proxy"]
  X --> A["API containers<br/>with the web app"]
  A --> D
  subgraph D ["Shared by all"]
    P[("PostgreSQL")]
    R[("Redis")]
    S[("S3 or a volume")]
  end
  D --> W["Worker containers"]
  W --> M["Mail service"]
```

## Services

| Service | Needs |
| --- | --- |
| **PostgreSQL 18** or later | An admin role for the first migration |
| **Redis 7** or later | `maxmemory-policy noeviction`, and data on disk (`appendonly yes`). Queued jobs live only there until they run. |
| **S3 or a shared volume** | For files. Containers don't share a disk, so local files need `STORAGE_SHARED=on` and a volume every process mounts. |
| **A mail service** | SMTP, Resend, Postmark, SendGrid or SES ([core/mail](../apps/api/src/core/mail/README.md)) |
| **Gotenberg** | Optional: only for PDFs ([modules/documents](../apps/api/src/modules/documents/README.md)) |

## Database roles

The app uses three roles on one database, so a mistake in a request can never reach past its tenant:

| Variable | Role | Used by |
| --- | --- | --- |
| `DATABASE_URL` | the app's: owns nothing, can't bypass row-level security | API and worker |
| `DATABASE_OWNER_URL` | the owner: runs migrations, makes the other two | `node dist/migrate` only |
| `DATABASE_MAINTENANCE_URL` | works across tenants | `node dist/migrate`, which makes it, and the workers |

Choose the names and passwords in the URLs. The first migration makes the roles, so give it all three URLs. Without `DATABASE_MAINTENANCE_URL` it makes no maintenance role, and says so.

The owner must be a superuser or have `BYPASSRLS` to make the maintenance role. If yours isn't, the error says what a superuser runs once ([roles](../apps/api/src/core/database/README.md#roles)).

### A managed PostgreSQL

Its admin is the owner role. Check three things:

- **TLS.** Save the provider's CA certificate, and end each URL with `?sslmode=verify-full&sslrootcert=/path/to/ca.pem`.
- **`SHOW synchronous_commit`.** Some providers turn it off, and a crash then loses the last half second of saved work. After the first migration, as the owner: `ALTER ROLE <role> SET synchronous_commit = on`, for the app's role and the maintenance role.
- **`max_connections`.** It is low on small plans ([scaling](scaling.md#connections)).

## What a production start needs

The image sets `NODE_ENV=production`. A wrong value stops the start, and the error names the variable. Some of these have a default that suits development only, and don't stop it.

| Variable | Set it to |
| --- | --- |
| `DATABASE_URL`, `DATABASE_OWNER_URL`, `DATABASE_MAINTENANCE_URL` | the three roles above |
| `REDIS_URL` | your Redis. `rediss://` turns TLS on. |
| `APP_URL` | the public address, `https://…`. Mail links and sign-in use it. |
| `DATA_ENCRYPTION_KEYS`, `BLIND_INDEX_KEYS` | a new key for each: `openssl rand -base64 32` ([encryption keys](encryption-keys.md)) |
| `MAIL_TRANSPORT`, its credentials, `MAIL_FROM` | your mail service. The default writes mail to files. |
| `STORAGE_DRIVER=s3` and the bucket | your file store |
| `TRUST_PROXY` | your proxy's address or subnet, so nobody can fake theirs |
| `OPERATOR_TENANT` | with `TENANCY=multi`: the operators' tenant, `operators` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | your first administrator, before the first start |
| `SERVICE_NAME` | your app's name |
| `APP_ROLE` | `api` for the API's containers. `node dist/worker` sets its own. |

Every variable, with its default: [settings](../apps/api/env.example).

**Secrets as files.** A variable marked `Secret` also takes `<NAME>_FILE`, the path of a file that holds the value (a Docker or Kubernetes secret).

**Refused in production:** a rate limit multiplier above 1, the stub captcha, and passkeys on `localhost` or without HTTPS.

## The order of a deploy

1. Run `node dist/migrate` with the new image. The old release keeps serving meanwhile.
2. Replace the API's containers one at a time, each once `/health/ready` answers 200.
3. Replace the workers.

Migrations must leave the running release working ([rules](migrations.md#rules)).

## Health checks

| Route | Use it for |
| --- | --- |
| `GET /health/ready` | the load balancer and the readiness probe: 503 when the database or Redis doesn't answer, and during shutdown |
| `GET /health/live` | the liveness probe: the process runs. It asks nothing else. |
| `GET /health/version` | the version and the commit being run |

Give the probe a few seconds, and take an instance out after three failures. A probe that gives up after one second takes every busy instance out at once.

A worker answers the first two as well. When an API and a worker share a host and its environment, set `WORKER_HEALTH_PORT`.

## Shutdown

On SIGTERM a process stops being ready, finishes its jobs, waits `SHUTDOWN_DRAIN_MS` (5 seconds), then closes.

- Keep that wait above the balancer's check interval times its failure count.
- Give the orchestrator a stop timeout longer than that wait plus your longest job.
- `KEEP_ALIVE_TIMEOUT_MS` (65 seconds) must be above the balancer's idle timeout, or it answers a 502 now and then. AWS uses 60 seconds, Google 600.

## Maintenance

`APP_MODE=read-only` or `maintenance` refuses requests and pauses jobs. It doesn't stop every write: running jobs, webhook deliveries and the operators' routes go on. For a database that must stand still, stop the API and the workers ([modules/mode](../apps/api/src/modules/mode/README.md)).

A page to show while everything is down is your proxy's.

## Next

- [Production checklist](production-checklist.md)
- [Security](security.md): what is on, and what you turn on
- [Sizing](sizing.md) and [scaling](scaling.md)
- [Backup and restore](backup-and-restore.md)
