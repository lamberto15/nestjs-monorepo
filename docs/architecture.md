# Architecture

Where things are, how the API is layered, and how its parts reach each other. Two rules explain most of it: **a module owns everything about itself**, and **dependencies go one way**.

## The repository

| Path | What it is |
| --- | --- |
| `apps/api` | The NestJS API: the modules, the migrations (`drizzle/`), the feature generator (`schematics/`) |
| `apps/web` | The web app. The API serves its build. |
| `apps/web-e2e` | Browser tests of the built app |
| `packages/ui` | The web app's components |
| `packages/api-client` | The typed client, generated from the API |
| `tools` | The repository's scripts |
| `docs` | These pages |
| `website` | The site that shows them <!-- template-only --> |

It is one pnpm workspace, and Turborepo runs a command in every package that has it.

## Four levels

`apps/api/src` has four folders, and each may import only the ones before it:

```mermaid
flowchart RL
  F["features"] --> M["modules"] --> I["iam"] --> C["core"]
```

An arrow is "may import".

| Level | Holds | Examples |
| --- | --- | --- |
| `core` | What everything stands on. Never removed. | database, tenancy, HTTP, queues, mail |
| `iam` | Who is calling, and what they may do | sign-in, tenants, roles, audit |
| `modules` | Capabilities you keep or delete | records, comments, webhooks, search |
| `features` | Your business | empty until you generate one |

Inside a level, a module uses another only through what it exports, and never in a circle. A test (`src/module-graph.spec.ts`) fails on an import of a higher level and on a cycle.

This is what makes a module removable: nothing below it knows it exists.

## A module is one folder

It holds everything about one capability:

| File | Is |
| --- | --- |
| `<name>.module.ts` | the NestJS module, one line in `app.module.ts` |
| `<name>.controller.ts`, `<name>.service.ts`, `<name>.repository.ts` | HTTP, rules, queries |
| `<name>.tables.ts` | its tables |
| `<name>.config.ts` | its environment variables, checked at start |
| `i18n/en.json` | its texts |
| `*.spec.ts`, `*.e2e-spec.ts` | its tests |
| `README.md` | its reference |

There is no central list of tables, variables or texts: they are found by their file names. `app.module.ts` is the only file that names the modules.

## How modules reach each other

A lower module can't import the one that extends it. So it is the other way round:

- **It publishes an event.** `iam/api-clients` says "a client was deleted", and `modules/webhooks` reacts. The event is stored in the same transaction as the change, so it is delivered only if the change commits.
- **It defines a decorator.** `modules/search` defines `@SearchSource()`. Whoever has something to search marks a provider with it, and search finds them at start.
- **It takes registrations.** A feature calls `AccessModule.forFeature()` with its permissions in its own module.

For example, a key of an API client is changed. `iam/api-clients` doesn't know who listens:

```mermaid
flowchart LR
  A["iam/api-clients<br/>publishes the event"] --> E["security.api-key-rotated"]
  E --> W["modules/webhooks<br/>tells the client's systems"]
```

All of them, and how to use them in your code: [extending](extending.md).

## Records

Most business objects are records: one declaration, from which the engine derives the table, routes, permissions and lists ([how records work](records.md)).

## Processes

One image runs as the API and as the worker. They share PostgreSQL and Redis, and never call each other.

```mermaid
flowchart TD
  B["Browser, mobile app, API client"] -->|"HTTP, WebSocket"| A["API<br/>dist/main"]
  A -->|"rows, events"| P[("PostgreSQL")]
  A -->|"jobs"| R[("Redis")]
  P --> W["Worker<br/>dist/worker"]
  R --> W
  W --> X["Mail, webhooks"]
```

One build has four entry points:

| Command | Runs |
| --- | --- |
| `node dist/main` | the API, the web app and the sockets |
| `node dist/worker` | queues and scheduled jobs, with no HTTP but its health probes |
| `node dist/migrate` | the migrations, then the database roles |
| `node dist/cli` | the operator CLI |

`APP_ROLE` says what a process does: `api`, `worker`, or `all` (both, the default). Development runs one process, and a small deployment may too. Larger ones run each apart, so a heavy job never slows a request ([scaling](scaling.md)).

A module may add a role of its own for long-running work, with `@ProcessRole()` ([core/queues](../apps/api/src/core/queues/README.md)).

## Next

- [How a request travels](request-lifecycle.md)
- [How tenants are kept apart](tenancy.md)
- [Background work](background-work.md)
- [Why it is built this way](decisions.md)
