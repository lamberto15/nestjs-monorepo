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

**Signing in is slow on purpose:** a process checks 6 passwords a second. Up to 20 more wait, 5 seconds at most. Any beyond that get a 503 `server_busy`.

## Storage

- A new record: about 5 KB of the database, with its history and audit trail.
- A change: 2.5 KB.
- Files come on top.

## A very large table

A billion entries of a [journal](../apps/api/src/modules/journal/README.md), a year of calls and messages about five million records, took 231 GB. PostgreSQL on 6 shared cores and 16 GB answered 300 requests a second beside them, 95% within 50 ms. Where half the requests write, plan for 100 a second for each API process.

## Next

[Scaling](scaling.md): what to change when you add processes.
