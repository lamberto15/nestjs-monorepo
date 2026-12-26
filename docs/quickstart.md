# Quickstart

A running project on your machine: the API, the web app and demo data. The commands take a few minutes, most of it downloads.

## Before you start

- Node 26 or later (`node --version`)
- pnpm (`pnpm --version`). If it is missing: `npm install -g pnpm`
- Docker, running (`docker info`)
- Ports 3000, 5173, 5432 and 6379 free. Taken already? [Two projects on one machine](development.md#two-projects-on-one-machine)

## 1. Create the project

```bash
pnpm create nestjs-monorepo my-app
cd my-app
```

It downloads the newest release, names the project after its folder, commits that on `main` and installs the packages.

## 2. Start PostgreSQL and Redis

```bash
pnpm services:up
```

## 3. Write the settings

```bash
pnpm run setup
```

```text
Writing …/apps/api/.env from env.example.
Generated (not shown): DATA_ENCRYPTION_KEYS, BLIND_INDEX_KEYS, CURSOR_KEYS.
Set for development: WEB_URL=http://localhost:5173.
Wrote …/apps/api/.env.
ok: every REQUIRED variable is set.
```

It is `pnpm run setup`: `pnpm setup` is a command of pnpm's own.

## 4. Start the app

```bash
pnpm dev
```

The first start creates the database's tables, the first tenant (a company that uses the app, with its own users and data: [tenancy](tenancy.md)) and its administrator. It is ready when http://localhost:3000/health/ready answers.

- The web app: http://localhost:5173
- The API's reference: http://localhost:3000/api

## 5. Add demo data and sign in

In a second terminal, in the same folder:

```bash
pnpm db:seed:demo
```

```text
Demo data in the tenant "Demo Company": 7 users, 3 units. Their passwords, shown once:

  noah.fischer@demo.example.com  …  Noah Fischer (Administrator, Editor)
  maya.patel@demo.example.com    …  Maya Patel (Editor, Unit lead)
  …
```

If it says the database isn't marked as a development database, run `pnpm db:mark-dev` and try again.

Open http://localhost:5173 and sign in as `noah.fischer@demo.example.com` with the password it printed.

![The dashboard of the demo company](images/dashboard-light.webp)

## Next

- [Guided tour](guided-tour.md): what you are looking at.
- [Your first feature](first-feature.md): a customers list with its API, pages and tests.
- [From template to product](getting-started.md): the name, your own administrator, the tenancy, what to remove.

To stop: Ctrl+C, then `pnpm services:down`. The data stays for the next start.

Something failed? [Troubleshooting](troubleshooting.md).
