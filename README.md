# nestjs-monorepo

A NestJS 12 template for business applications: an API, a web app and a typed client in one repository. You start from a copy, remove the modules you don't need, and generate your own records on top.

**[Documentation](https://lamberto15.github.io/nestjs-monorepo/)** · [Quickstart](docs/quickstart.md) · [Modules](docs/modules.md) · [Releases](https://github.com/lamberto15/nestjs-monorepo/releases)

![The dashboard, with demo data](docs/images/dashboard.webp)

## What is in it

- **Tenants:** many customers in one database, kept apart by PostgreSQL row-level security. Or one tenant.
- **Sign-in:** passwords, passkeys, magic links, two-factor, SSO with SCIM.
- **Permissions:** roles, conditions, field permissions, organizational units, API keys and an audit log.
- **Records from a generator:** one command writes the table, the API, the web pages and the tests. Add tags, comments, files, approvals, imports, exports and more.
- **Background work:** queues, scheduled jobs, domain events, workflows, mail, notifications and webhooks.
- **AI:** an assistant that acts with the user's permissions, and an MCP endpoint.

Each is a module in its own folder. You keep it, or remove it with one command.

Built on the first-party `@nestjs/*` packages, Drizzle, PostgreSQL and Redis, with React, TanStack and shadcn for the web app.

## Start

You need Node 26 or later, pnpm and Docker.

```bash
pnpm create nestjs-monorepo my-app
cd my-app
pnpm services:up          # PostgreSQL and Redis
pnpm run setup            # writes apps/api/.env, with generated keys
pnpm dev                  # the web app on http://localhost:5173, the API on http://localhost:3000
```

In a second terminal, add a demo company and sign in with an address and password it prints:

```bash
pnpm db:seed:demo
```

The same, step by step: [quickstart](docs/quickstart.md).

## Then

| To | Read |
| --- | --- |
| Make a first record, with a rule and a test | [Your first feature](docs/first-feature.md) |
| Turn the copy into your product | [From template to product](docs/getting-started.md) |
| See how it is built | [Architecture](docs/architecture.md) |
| Change a module without editing it | [Extending](docs/extending.md) |
| Put it on a server | [Deployment](docs/deployment.md) |
| Take a later release | [Upgrading](docs/upgrading.md) |

## With a coding agent

The rules, four task skills and a README for every module are in the repository, so an agent can start with no setup: [AI-assisted development](docs/ai-assisted-development.md).

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

Licence: [MIT](LICENSE).
