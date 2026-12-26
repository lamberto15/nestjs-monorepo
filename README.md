# My app

A business application: a NestJS API and the web app it serves, started from the [nestjs-monorepo](https://github.com/lamberto15/nestjs-monorepo) template (`template.json` has its release).

## Start

You need Node 26 or later, pnpm and Docker.

```bash
pnpm install
pnpm services:up          # PostgreSQL and Redis
pnpm run setup            # writes apps/api/.env, with generated keys
pnpm dev                  # the web app on http://localhost:5173, the API on http://localhost:3000
```

In a second terminal, for a demo company with people to sign in as:

```bash
pnpm db:seed:demo
```

## Where things are

| Folder | Holds |
| --- | --- |
| `apps/api` | The API: `core`, `iam` and `modules` come from the template, `features` is this project's |
| `apps/web` | The web app |
| `packages` | The web app's components and the typed client |
| `docs` | How it works, and how to do things |

## Everyday commands

| To | Run |
| --- | --- |
| Make a record, with its API, pages and tests | `pnpm feature:add` ([how](docs/adding-a-feature.md)) |
| Take a module out | `pnpm module:remove <name>` ([how](docs/removing-a-module.md)) |
| Check a change | `pnpm lint && pnpm typecheck && pnpm test` ([testing](docs/testing.md)) |
| Take a later release of the template | `pnpm template:check` ([upgrading](docs/upgrading.md)) |

All of them: [commands](docs/commands.md).

## Read next

- [From template to product](docs/getting-started.md): what to set, name and remove first.
- [Architecture](docs/architecture.md): how the code is laid out, and why.
- [Deployment](docs/deployment.md): how to run it on a server.
- [AGENTS.md](AGENTS.md): the rules of the code, for people and coding agents.

The template is under the [MIT licence](LICENSE): its notice stays with its code.
