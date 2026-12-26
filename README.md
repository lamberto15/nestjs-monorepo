# nestjs-monorepo

[![CI](https://github.com/lamberto15/nestjs-monorepo/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lamberto15/nestjs-monorepo/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/create-nestjs-monorepo?label=release)](https://www.npmjs.com/package/create-nestjs-monorepo)
[![Documentation](https://img.shields.io/badge/docs-site-blue)](https://lamberto15.github.io/nestjs-monorepo/)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-green)](LICENSE)

A NestJS 12 template for business applications: an API, a web app and a typed client in one repository. You start from a copy, remove the modules you don't need, and generate your own records on top.

```bash
pnpm create nestjs-monorepo my-app
```

**[Documentation](https://lamberto15.github.io/nestjs-monorepo/)** · [Quickstart](docs/quickstart.md) · [Guided tour](docs/guided-tour.md) · [Modules](docs/modules.md) · [Releases](https://github.com/lamberto15/nestjs-monorepo/releases)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.webp">
  <img alt="The dashboard, with demo data" src="docs/images/dashboard-light.webp">
</picture>

## What you get

| Area | What is in it |
| --- | --- |
| **Tenants** | Many customers in one database, kept apart by PostgreSQL row-level security. Or one tenant, with a setting. |
| **Sign-in** | Passwords, passkeys, magic links, two-factor, Google, Microsoft and GitHub, and each tenant's own SSO with SCIM. |
| **Permissions** | Roles your administrators edit, conditions, field permissions, organizational units, API keys, an audit log. |
| **Records** | One command writes the table, the API, the web pages and the tests. Add tags, comments, files, approvals, imports, exports and more. |
| **Background work** | Queues, scheduled jobs, domain events, workflows, mail, notifications, webhooks. |
| **AI** | An assistant that acts with the user's permissions, and an MCP endpoint. |
| **Operations** | Settings and feature flags, quotas, health checks, metrics and traces, an operator CLI, one image to deploy. |

Each is a module in its own folder, with its own README. You keep it, or remove it with one command. [All the modules](docs/modules.md).

## See it

<table>
  <tr>
    <td width="50%"><img alt="A list of customers, with a filter" src="docs/images/list-light.webp"><br><b>Lists</b>: filters, saved views, bulk changes, import and export. Generated.</td>
    <td width="50%"><img alt="A customer with tags and its invoices" src="docs/images/record-light.webp"><br><b>A record</b>: its fields, the add-ons you chose for it, and what refers to it.</td>
  </tr>
  <tr>
    <td><img alt="Roles side by side" src="docs/images/roles-light.webp"><br><b>Roles</b>: administrators edit them, with no deploy.</td>
    <td><img alt="The audit log" src="docs/images/audit-light.webp"><br><b>Audit log</b>: who changed what, when and from where.</td>
  </tr>
</table>

<p align="center"><img alt="The same app on a phone" src="docs/images/phone.webp" width="720"></p>

More of it, with what to click: [guided tour](docs/guided-tour.md).

## How it fits together

```mermaid
flowchart LR
  C["Browser, mobile app,<br/>API client, AI agent"] --> A
  subgraph image ["One image"]
    A["API<br/>and the web app"]
    W["Worker<br/>jobs, events, mail"]
  end
  A --> P[("PostgreSQL")]
  A --> R[("Redis")]
  P --> W
  R --> W
```

Inside the API, code has four levels, and each may use only the ones before it. That is why a module can go without breaking the rest.

```mermaid
flowchart RL
  F["features<br/>your business"] --> M["modules<br/>keep or delete"] --> I["iam<br/>who may do what"] --> C["core<br/>the base"]
```

How it works, page by page: [architecture](docs/architecture.md) · [a request](docs/request-lifecycle.md) · [tenancy](docs/tenancy.md) · [identity](docs/identity.md) · [records](docs/records.md) · [background work](docs/background-work.md).

**Built on** the first-party `@nestjs/*` packages, Drizzle, PostgreSQL, Redis and BullMQ. The web app is React, TanStack Router and Query, Tailwind and shadcn.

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

Then make a record of your own. This writes the table, the API, the web pages and the tests:

```bash
pnpm feature:add customers --fields "name:string,email:string?,tier:enum(free|pro)" --addons tags,comments
```

The same, step by step: [quickstart](docs/quickstart.md), then [your first feature](docs/first-feature.md).

## Then

| To | Read |
| --- | --- |
| Turn the copy into your product | [From template to product](docs/getting-started.md) |
| Change a module without editing it | [Extending](docs/extending.md) |
| Take a module out | [Removing a module](docs/removing-a-module.md) |
| Put it on a server | [Deployment](docs/deployment.md), [production checklist](docs/production-checklist.md) |
| Know how much a server takes | [Sizing](docs/sizing.md) |
| Take a later release | [Upgrading](docs/upgrading.md) |

## With a coding agent

The rules, four task skills and a README for every module are in the repository, so an agent can start with no setup: [AI-assisted development](docs/ai-assisted-development.md).

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

Licence: [MIT](LICENSE).
