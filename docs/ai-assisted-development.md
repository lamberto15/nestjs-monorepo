# AI-assisted development

A coding agent can work in a project made from this template with no setup. The rules, the tasks and the checks are in the repository, where the agent reads them.

## What is ready

| In the repository | What it gives an agent |
| --- | --- |
| [`AGENTS.md`](../AGENTS.md) | The rules of the code, the commands, and a map of the documentation. `CLAUDE.md` points to it. |
| `apps/api/AGENTS.md`, `apps/web/AGENTS.md` | What to know before changing the API or the web app |
| `.agents/skills`, linked in `.claude/skills` | Four tasks, step by step (below) |
| A `README.md` in every module | What it does, how to use it, its settings and limits |
| `packages/api-client/openapi.json` | Every route of the API |

Codex, Cursor and other agents that read Agent Skills use `.agents/skills`. Claude Code uses `.claude/skills`.

## The skills

| Skill | Ask for |
| --- | --- |
| `template-add-feature` | a new record, a field, an add-on, a business rule |
| `template-extend-module` | a change in what a shipped module does |
| `template-remove-module` | removing a module you don't need |
| `template-upgrade` | a later release of the template |

An agent picks one by itself when your request matches.

## How to ask

Say what the business needs. The agent finds the command.

> Add a customers record with a name, an email and a tier (free, pro). It needs tags and comments. A pro customer must have an email, on imports too.

> Send the account owner a notification when an invoice is approved. Don't edit the approvals module.

> We don't need forms or AI. Remove them.

> Upgrade the template to the next release and tell me what conflicted.

## How a mistake is caught

The rules are checked by commands, not only written down:

| Command | Catches |
| --- | --- |
| `pnpm --filter api test src/module-graph.spec.ts` | An import that goes the wrong way, or a query outside a repository |
| `pnpm typecheck` | A web page that calls a route the API doesn't have |
| `pnpm lint`, `pnpm raw-sql`, `pnpm knip` | Style, SQL past the query builder, unused code |
| `pnpm env:check`, `pnpm client:check` | A setting or a route changed without its generated file |
| `pnpm --filter api test:e2e <path>` | A rule that doesn't hold on a real database |

At run time, a route that declares no permission answers 403, and PostgreSQL keeps tenants apart even when a query forgets to.

## What stays yours

- **`.env` files.** `AGENTS.md` tells agents never to write them.
- **Migrations.** Read the SQL before it is merged.
- **Data.** `--drop-tables`, and removing a feature of your own, delete rows for good.
- **The review.** Read the diff as you would a colleague's.

## Your own rules

Add a section to `AGENTS.md` for your project's decisions and words. Put a task of your own in `.agents/skills/<name>/SKILL.md`, and link it for Claude Code:

```bash
ln -s ../../.agents/skills/<name> .claude/skills/<name>
```

Git ignores other folders there, because packages install skills into them. Add a line for yours to `.gitignore`, as the `template-*` ones have.

**More skills:** NestJS publishes its own for its packages ([nestjs/agent-skills](https://github.com/nestjs/agent-skills)). They are optional.

## Reading these pages

This site is made from the repository's Markdown, so an agent in your project already has it. For one that hasn't:

- [`llms.txt`](https://lamberto15.github.io/nestjs-monorepo/llms.txt) lists every page.
- Add `.md` to a page's address for its text alone.

## An agent that uses the app

That is another thing: an agent acting in your running app, with a user's or an API client's permissions. See [the MCP server](../apps/api/src/modules/mcp/README.md), and [the in-app assistant](../apps/api/src/modules/ai/README.md).
