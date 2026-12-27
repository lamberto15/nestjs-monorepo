# Sizing

What one server or process can take, so you can choose a size. These were measured on this template in 2026, on dedicated cores, with 15 GB of data: 2,000 tenants, one of them with a million records. Four requests in five only read. On other hardware, or with your own features, measure again.

## To start with

One server for everything (PostgreSQL, Redis, the API and a worker), while there is little data (1 GB):

| Server | People at work at the same moment |
| --- | --- |
| 2 cores, 4 GB | about 480 |
| 4 cores, 8 GB, two API processes | about 960 |

95% of requests were answered within 0.1 s. Shared cores were 1.4 to 6 times slower, and each server differently.

## When you split it

| Part | Plan for |
| --- | --- |
| **An API process** | 180 requests a second, about 480 people at work. One core and 2 GB each, and at least two of them. |
| **PostgreSQL** | It fills up first: 4 cores answer about 550 requests a second, which is three or four API processes. |
| **A worker** | 2 GB. In a second, one sends 200 mails, or writes 20,000 rows of an export, 140 of an import, or 4 PDFs. |
| **Redis** | Little: 35 MB after three hours of that work. Finished jobs stay a week, at 23 to 45 KB each. |

An API process can reach 280 requests a second. From 230 on, one busy second makes everyone wait, which is why the plan is 180.

## Add API servers

Measured on 2026-12-27 with the API on servers of its own (4 dedicated cores, 8 GB, four processes each), and PostgreSQL (6 shared cores, 16 GB), Redis with the balancer, and two workers each on another. Tracing was on, with the traces kept outside this PostgreSQL. The data was small: 240 tenants, 11,000 users, 139,000 records, 1.2 GB.

| API servers | People at work, with room to spare | At most | Requests a second, at most | PostgreSQL's CPU |
| --- | --- | --- | --- | --- |
| 1 | 1,080 | 1,440 | 550 | about 20% |
| 2 | 1,800 | 2,400 | 910 | about 35% |
| 3 | 3,000 | 3,600 | 1,370 | about 55% |
| 4 | 4,200 | 4,800 | 1,800 | 60 to 80% |

With room to spare, 95% of requests were answered within 65 ms; at most, within 220 ms. One step further, they waited for seconds. A person at work does one thing every 12 seconds, about 4.6 requests.

Here the API fills up first, so each server adds the same. With much data PostgreSQL does: see the table above.

At 4,800 people the balancer took one core, and Redis and the workers next to nothing.

**Give Nestrix a PostgreSQL of its own.** With its data in the app's, 2,900 people took that PostgreSQL from about 50% to 80%, and 4,800 were too many: 95% of requests took up to 1.1 seconds instead of 0.17.

## Signing in

**Signing in is slow on purpose:** a process checks 5 to 6 passwords a second. Up to 20 more wait, 5 seconds at most. Any beyond that get a 503 `server_busy`.

## Storage

- A new record: about 5 KB of the database, with its history and audit trail.
- A change: 2.5 KB.
- Files come on top.

## A very large table

A billion entries of a [journal](../apps/api/src/modules/journal/README.md), a year of calls and messages about five million records, took 231 GB. PostgreSQL on 6 shared cores and 16 GB answered 300 requests a second beside them, 95% within 50 ms. Where half the requests write, plan for 100 a second for each API process.

## Next

[Scaling](scaling.md): what to change when you add processes.
