# Troubleshooting

What you see, why, and what to do. Mistakes in code, by topic: [pitfalls](pitfalls.md).

## Setup

### "Cannot connect to the Docker daemon"

`pnpm services:up` needs Docker running. Start it, and check with `docker info`.

### "port is already allocated"

Another PostgreSQL or Redis uses the port. Stop it, or [give this project its own ports](development.md#two-projects-on-one-machine).

### `pnpm setup` changed my shell and wrote no `.env`

`pnpm setup` is pnpm's own command. The project's is `pnpm run setup`.

### "Invalid environment:" and the app stops

A setting is missing or wrong. The lines below it name each variable. What each takes: [`apps/api/env.example`](../apps/api/env.example).

### "did not open: unknown key"

The database holds values encrypted with another key. In development, two projects share one database: [give the second its own](development.md#two-projects-on-one-machine). In production, a key was removed too early: put it back at the end of `DATA_ENCRYPTION_KEYS` ([encryption keys](encryption-keys.md)).

### "This database isn't marked as a development database"

The demo seed runs only on a database that is marked. The development services mark theirs when Docker can read the project's folder, and some Docker setups don't share every folder. If it really is a development database:

```bash
pnpm db:mark-dev
```

## Commands

### `npx` says "EBADDEVENGINES"

The project uses pnpm only. Run `pnpm dlx <package>` or `pnpm exec <command>`.

### `pnpm dlx` says "Failed to parse pnpm-workspace.yaml"

Your global pnpm is older than the project's. Inside the project pnpm switches to the right version, but `pnpm dlx` doesn't. Update it: `npm install -g pnpm`.

### A commit is refused

The hooks check the staged files and the message. Messages are [Conventional Commits](https://www.conventionalcommits.org), such as `fix(customers): keep the tier on import`.

## The running app

### A page answers 500, and the log says "Missing translation"

`pnpm dev` was running when the feature was generated, and may have missed a file of its new folder. Restart it.

### Every route answers 403 `onboarding_required`

You are signed in as the first start's `admin@example.com`. It must change its password and address first. The web app walks through it ([your administrator](getting-started.md#3-make-your-administrator)).

### My new route answers 403

It declares no access check. Add `@Can()`, `@Can.Anyone()` or `@Public()`.

### Nobody may use the operators' routes

With `TENANCY=multi`, set `OPERATOR_TENANT=operators` and restart.

### No mail arrives

In development mail is written to `apps/api/.data/mail`. In production, set `MAIL_TRANSPORT`, and check that a worker runs: mail is sent by a queue.

### Exports, webhooks and mail wait for ever

No worker runs. With `APP_ROLE=api` containers, also run one with `node dist/worker`.

### Sign-in answers 503 `server_busy`

Too many people sign in at once for one process. Checking a password is slow on purpose. Try again, or add an API process ([sizing](sizing.md)).

### Everyone behind the proxy is rate limited together

The app takes the proxy's address for the client's. Set `TRUST_PROXY` to the proxy's address, and let the proxy send `X-Forwarded-For`.

## Tests

### The end-to-end tests can't connect

They need PostgreSQL and Redis: `pnpm services:up`.

### A test fails, and says nothing of why

Run it with `TEST_LOGS=1`, which shows the app's errors.

## Still stuck?

Every error the API answers carries a `requestId`. Search the log for it. A bug in the template: [open an issue](https://github.com/lamberto15/nestjs-monorepo/issues). A security problem: [report it privately](https://github.com/lamberto15/nestjs-monorepo/security/policy).
