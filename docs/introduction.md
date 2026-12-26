# What it is

nestjs-monorepo is a template for business applications: an API, a web app and a typed client in one repository. You start a project from it, delete the modules you don't need, and generate your own records on top.

It is code you own, not a framework you depend on. `pnpm create nestjs-monorepo` gives you a copy with its history, so you may merge a later release, or never do.

## What is in it

- **The API** (`apps/api`): NestJS 12 on its first-party `@nestjs/*` packages, Drizzle and PostgreSQL.
- **The web app** (`apps/web`): React, TanStack Router and Query, Tailwind and shadcn components. The API serves it, so a deployment has one image and one origin.
- **The typed client** (`packages/api-client`): generated from the API's OpenAPI document.
- **The feature generator**: one command writes a record's table, routes, permissions, web pages and tests.

Every capability is a module you keep or delete:

| Area | What you get |
| --- | --- |
| Tenants | Many customers in one database, kept apart by row-level security. Or one tenant. |
| Sign-in | Passwords, passkeys, magic links, two-factor, Google, Microsoft and GitHub, SAML and OpenID Connect per tenant, SCIM. |
| Access | Roles, conditions, field permissions, organizational units, API keys, audit log. |
| Records | Lists, search, saved views, tags, comments, files, approvals, revisions, custom fields, imports and exports. |
| Background work | Queues, scheduled jobs, domain events, workflows. |
| Communication | Mail, in-app and push notifications, webhooks, realtime. |
| AI | An assistant that acts with the user's permissions, and an MCP endpoint. |
| Operations | Settings and feature flags, quotas, usage, health checks, metrics and traces, an operator CLI. |

The full list: [modules](modules.md).

## Who it is for

Teams that build an internal tool or a SaaS product where people sign in, own records and need permissions, an audit trail and background work.

It is probably not for you when:

- you need a small service with no users: `nest new` is enough;
- you can't use PostgreSQL and Redis: both are required;
- you want a hosted platform: the template builds an image, and running it is yours ([deployment](deployment.md)).

## What it asks of you

- **Node 26 or later, pnpm, Docker** for development. PostgreSQL 18 and Redis 7 in production.
- **Its rules.** Modules own their folder, dependencies go one way, and there is no raw SQL. They are what makes a module removable and a release mergeable ([architecture](architecture.md)).
- **The maintenance of your copy.** Upgrading is best-effort: no release promises compatibility with what you changed ([upgrading](upgrading.md)).

It is English only for now: texts are in translation catalogs, so a language is added, not retrofitted. The licence is [MIT](../LICENSE).

## Where to go

- Try it: [quickstart](quickstart.md).
- See it: [guided tour](guided-tour.md).
- Build on it: [your first feature](first-feature.md).
- Using a coding agent: [AI-assisted development](ai-assisted-development.md).
