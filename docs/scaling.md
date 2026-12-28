# Scaling

How to run more than one instance, and what they share. How much one can take: [sizing](sizing.md).

## Add processes

Run as many API and worker containers as you need, from the same image.

- **Run them apart.** `APP_ROLE=api` for the API and `node dist/worker` for workers, so a heavy job never slows a request.
- **Give a heavy queue its own worker:** `WORKER_QUEUES` names the queues a worker takes, `WORKER_QUEUES_EXCLUDE` those it leaves.
- **When to add one:** a process uses one core, so it can be full while the host is not. At 80 % it logs `This process is almost full` ([`process_busy_ratio`](observability.md)).
- **Scheduled jobs** run on one instance at a time, however many there are.

## What every instance shares

| Shared | Why |
| --- | --- |
| The database | Sessions, locks and the app's own keys live there |
| Redis | Queues, rate limits, and realtime messages between instances |
| `DATA_ENCRYPTION_KEYS`, `BLIND_INDEX_KEYS` | Each must read what another wrote |
| Files | S3, or a volume every process mounts |

The balancer needs no sticky sessions. It must let WebSockets through.

## Connections

Each process holds up to 10 database connections (`DATABASE_POOL_MAX`), kept through 10 minutes of rest, a worker 3 more for work across tenants (`DATABASE_MAINTENANCE_POOL_MAX`), and one more to renew the locks it holds. The sum over all processes must stay under PostgreSQL's `max_connections`.

Past that, put a pooler in front, in transaction mode. For PgBouncer:

- point the API and the workers at it, and `node dist/migrate` at PostgreSQL itself;
- leave `max_prepared_statements` above 0 (PgBouncer 1.21 or later): the queries every request makes are prepared once per connection;
- set `ignore_startup_parameters = statement_timeout,idle_in_transaction_session_timeout`;
- set those two on the app's and the maintenance role instead (`ALTER ROLE … SET`).

## When one dies

Measured with four API servers and 2,900 people at work ([sizing](sizing.md#add-api-servers)). The balancer asks `/health/ready` every second, and takes an instance out after two failures.

| What was killed | Requests that failed |
| --- | --- |
| One of 16 API processes | none |
| One of four API servers | 1% in 45 seconds; none when it came back |
| A worker | none |
| Redis | 2.7% in 60 seconds, all with a 503 |
| The balancer, the only one | 0.9% in 45 seconds |

At one and a half times what they could take, 2% of requests got an error and the rest waited for seconds. Once the load was normal again, so was everything, with nothing to restart.

## Behind a proxy

Set `TRUST_PROXY` to the proxy's address or subnet. Unset, any host on a private network may claim another address, and so pass the rate limits and the allowlists of API keys.

## A customer that outgrows the rest

Move its tenant to a server of its own: [moving a tenant](moving-a-tenant.md).
