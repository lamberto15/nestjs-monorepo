# Working on the project

Day-to-day development: starting it, settings, demo data, and what runs on a commit. First time? [Quickstart](quickstart.md). Every command: [commands](commands.md).

## Setup

After a fresh clone:

```bash
pnpm install              # also installs the git hooks
pnpm services:up          # PostgreSQL and Redis
pnpm run setup            # writes apps/api/.env with generated keys
pnpm dev                  # the API on port 3000, the web app on port 5173
```

- `pnpm dev` runs the queues and scheduled jobs in the API's process, and applies new migrations when it starts.
- It reloads on a change of code. **Restart it after adding a feature or changing a text** (`i18n/*.json`): texts are read at start.
- In a fresh clone, run `pnpm build` once before a single package's `typecheck` or `build`, so the packages it uses are built.

## Settings

Each module declares its variables in its `*.config.ts`, checked at start. `apps/api/env.example` is generated from them: after a change run `pnpm env:example`, and never edit that file. Your own values are in `apps/api/.env`, which git ignores.

## Demo data

`pnpm db:seed:demo` adds a demo company with seven people in three units, and prints their passwords once. It refuses any database that is not marked as a development one ([demo](../apps/api/src/demo/README.md)).

## Mail and files

Mail is written to `apps/api/.data/mail`, one file each. Uploads go to `apps/api/.data` too. To use an S3 store instead: `pnpm storage:up`, then `STORAGE_DRIVER=s3` with the key it prints.

## See where time goes

`pnpm traces:up` starts Nestrix. Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` in `apps/api/.env`, restart `pnpm dev`, and open http://localhost:4318. What it shows and the password: [observability](observability.md#traces-in-development).

## Two projects on one machine

Projects made from the template use the same ports and would share one database, and one of them fails with "did not open: unknown key". Give the second its own services, before its first `services:up`:

```bash
pnpm run setup --dev-ports 1   # PostgreSQL on 5433, Redis on 6380, and so on
pnpm services:up
```

A third project takes `2`. The command writes the ports to `.env` at the root and points `apps/api/.env` and the tests at them. Its database starts empty.

`pnpm dev` still uses ports 3000 and 5173 for both, so run one at a time, or set `PORT`, `APP_URL` and `WEB_URL` for the second, and `API_URL` for its web app.

## Local HTTPS

Behind a proxy that gives the web app a name (`https://app.example.test` to port 5173): set `DEV_HOST=app.example.test` in `apps/web/.env.local`, and point `APP_URL`, `WEB_URL`, `PASSKEY_RP_ID` and `PASSKEY_ORIGINS` in `apps/api/.env` at it. Passkeys then work from another device too.

## Typed client

`packages/api-client` is generated from the API. After a change of a route or schema:

```bash
pnpm client:generate
```

Commit what it writes, and never edit `openapi.json`, `schema.ts` or `realtime-events.ts` by hand. How to use the client: [its README](../packages/api-client/README.md).

## Git hooks

On a commit, only on the files you staged: Prettier (TypeScript only), oxlint and the raw SQL check. The message must be a [Conventional Commit](https://www.conventionalcommits.org): `feat(customers): add a phone number`.

To skip them once: `git commit --no-verify`. CI runs them again.

## Static checks

- `pnpm knip`: unused files, exports and dependencies. Exceptions are in `knip.jsonc`, each with its reason.
- `pnpm raw-sql`: SQL that goes past the query builder, against the list in `tools/ci/raw-sql.allow.json`.

## Next

[Changing the database](migrations.md), [testing](testing.md), [the web app](web-app.md), and [pitfalls](pitfalls.md): mistakes already made.
