# nestjs-monorepo

A NestJS 12 template on first-party `@nestjs/*` packages: an API, a web app and a typed client. Every capability is a self-contained module you keep or delete.

```bash
pnpm create nestjs-monorepo my-app   # your project, from the newest release
```

In the box:

- Multi-tenant (or single) on PostgreSQL row-level security.
- Sign-in with passwords, passkeys, two-factor and SSO with SCIM; roles, units and an audit log.
- A generator for business records, with tags, comments, attachments, approvals, imports and exports.
- Queues, scheduled jobs, mail, notifications, webhooks, search, AI and MCP.

Then, in the project (or in a clone of this repository):

```bash
pnpm install
pnpm services:up          # PostgreSQL and Redis
pnpm run setup            # apps/api/.env, with generated keys
pnpm dev                  # the API on http://localhost:3000, the web app on http://localhost:5173
pnpm traces:up            # optional: Nestrix on http://localhost:4318, to see where requests spend their time
pnpm feature:add          # your first feature
```

- [docs/getting-started.md](docs/getting-started.md): from a copy of the template to a deployed app, step by step.
- [AGENTS.md](AGENTS.md): the rules the code follows, the decisions, and the map of the docs.
- [docs/architecture.md](docs/architecture.md): where things are and how they fit.
- [docs/development.md](docs/development.md): setup, commands and tests.
- [docs/adding-a-feature.md](docs/adding-a-feature.md): the feature generator.
- [docs/deployment.md](docs/deployment.md): the image and what a deployment needs.
- [PORTING.md](PORTING.md): what came from the earlier template and what changed.

Licence: [MIT](LICENSE).
