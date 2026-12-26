# Commands

Run them from the repository's root. Settings are in [settings](../apps/api/env.example).

## Every day

| Command | Does |
| --- | --- |
| `pnpm dev` | Starts the API and the web app, and reloads on a change |
| `pnpm services:up`, `pnpm services:down` | Starts and stops PostgreSQL and Redis |
| `pnpm build` | Builds every package |
| `pnpm lint` | oxlint, with type information |
| `pnpm typecheck` | Type-checks every package, tests included |
| `pnpm test` | Unit tests of every package |
| `pnpm test:e2e` | The API's end-to-end tests |
| `pnpm test:e2e:web` | The web app's browser tests |

## Setting up

| Command | Does |
| --- | --- |
| `pnpm create nestjs-monorepo <folder>` | A new project from the newest release. `--version` picks another. |
| `pnpm run setup` | Writes `apps/api/.env` with generated keys. Safe to repeat: it keeps what is there. |
| `pnpm run setup --check` | Checks the file, writes nothing |
| `pnpm run setup --dry-run` | Says what it would do |
| `pnpm run setup --rotate` | Puts a new key in front of each key list. For development only: [production](encryption-keys.md) takes more steps. |
| `pnpm run setup --web-push <mailto:… or https://…>` | Turns web push on, with a key pair |
| `pnpm run setup --dev-ports <n>` | Gives the project its own ports and services |
| `pnpm db:seed:demo` | Fills a development database with a demo company |
| `pnpm db:mark-dev` | Marks a database as a development one, which the seed requires |
| `pnpm storage:up` | Starts a local S3-compatible store |
| `pnpm traces:up` | Starts Nestrix, to see traces |

## Features and modules

| Command | Does |
| --- | --- |
| `pnpm feature:add <name> --fields "…" --addons …` | Generates a record ([options](adding-a-feature.md)) |
| `pnpm module:list` | Every optional module, and what uses it |
| `pnpm module:remove <name>` | Shows what a removal would do. `--apply` does it. |
| `pnpm template:check [tag]` | The template files you changed, and what merging that tag would conflict in |

## After a change

| You changed | Run |
| --- | --- |
| A table or a record's fields | `pnpm --filter api db:generate --name <what>` |
| A route or a schema | `pnpm client:generate` |
| A module's variables (`*.config.ts`) | `pnpm env:example` |

CI fails when one is forgotten: `pnpm client:check` and `pnpm env:check` say so locally.

## Checks

| Command | Does |
| --- | --- |
| `pnpm knip` | Unused files, exports and dependencies |
| `pnpm raw-sql` | Raw SQL that is not on the allowed list |
| `pnpm test:tools` | The tests of `tools/` |

## In one package

`pnpm --filter <package> <script>`, where the package is `api`, `@nestjs-monorepo/web`, `@nestjs-monorepo/ui`, `@nestjs-monorepo/api-client` or `@nestjs-monorepo/web-e2e`. The API also has:

| Command | Does |
| --- | --- |
| `pnpm --filter api dev:worker` | A worker of its own, beside an API started with `APP_ROLE=api` |
| `pnpm --filter api test:watch` | Unit tests again on every change |
| `pnpm --filter api test:cov` | Unit tests with the coverage thresholds |
| `pnpm --filter api db:migrate` | Applies the migrations in development. A deployment runs `node dist/migrate`, which also makes the roles. |
| `pnpm --filter api format` | Prettier |

## In the image

| Command | Does |
| --- | --- |
| `node dist/main` | The API and the web app (the default) |
| `node dist/worker` | Queues and scheduled jobs |
| `node dist/migrate` | The migrations, once per deploy |
| `node dist/cli <command>` | The operator CLI |

## The operator CLI

`pnpm ops <command>` in development, `node dist/cli <command>` in the image: create a tenant, reset a password, look at queues, rotate keys, move a tenant. A command that changes something says what it will do and asks first. Every command: [cli](../apps/api/src/cli/README.md).
