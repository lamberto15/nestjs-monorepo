# src/cli: the operator CLI

Break-glass commands over the app's own services, run on a server by someone
who holds its environment. A third entry next to `main.ts` and `worker.ts`
(`src/cli.ts`), built with nest-commander on `CliModule` (the app plus the
account and tenant commands). It boots as APP_ROLE=api: no workers, relay or cron jobs, no HTTP
listener; what a command starts (a security alert's mail) waits in the queue.
It also sets FIRST_START_SEED=off, so a fresh database stays empty for
`tenant:import`.

```bash
pnpm ops <command>                                   # development
node dist/cli <command>                              # in the image (a deployment)
```

Every changing command shows what it will do and asks; `--yes` skips the
question (scripts), and without a terminal it refuses instead. Writes run as
`system:ops`, and the audit entry names the operator's OS user and host. The
queue, dead-letter and `keys:reencrypt` commands write no audit entry.
One-time passwords go to the terminal only, never the logs or audit.

| Command                                                           | Does                                            |
| ----------------------------------------------------------------- | ----------------------------------------------- |
| `tenant:list`                                                     | tenants and member counts                       |
| `tenant:create <slug> -a <email> [-n name]`                       | tenant, roles, first administrator              |
| `admin:create <email> -t <tenant> [-n name]`                      | make an account an administrator, or again one  |
| `user:reset-password <email>`                                     | one-time password, signed out everywhere        |
| `user:remove-mfa <email>`                                         | no authenticator, signed out everywhere         |
| `user:unlock <email>`                                             | clear the second-factor lockout                 |
| `queue:list`, `queue:pause\|resume\|retry-failed <name>`          | queues (modules/ops)                            |
| `dead-letter:list`, `dead-letter:retry\|discard [ids...] [--all]` | outbox dead letters                             |
| `user:list <tenant>`                                              | a tenant's users, roles, two-factor             |
| `setting:delete <key> --tenant <t> \| --platform`                 | remove a stored setting value (settings)        |
| `notifications:settle <email> [--before]`                         | drop a person's undelivered notifications       |
| `diagnostics [--test]`                                            | the integrations; safe probes (modules/ops)     |
| `backlog:count --tenant \| --global`                              | the outbox and mail backlog, counted (dry run)  |
| `backlog:discard\|retry <outbox\|mail> --tenant \| --global`      | the outbox and mail backlog (modules/ops)       |
| `keys:generate`, `keys:status`, `keys:reencrypt`                  | encryption keys (modules/encryption-admin)      |
| `tenant:freeze\|thaw <tenant>`                                    | read only for everyone, or writable again       |
| `tenant:export <tenant> -o <dir>`                                 | a tenant's encrypted archive for its move       |
| `tenant:import <archive> [-k key-file]`                           | put it on this server, verified                 |
| `tenant:moved <tenant> [--erase-accounts]`                        | erase a moved tenant here (modules/tenant-move) |
| `account:erase <email>`                                           | delete an account in no tenant                  |

The commands call services; none repeats their logic.

**Where a command lives.** The account and tenant commands are this
folder's (`commands.ts`, plans in `accounts.service.ts`, over what iam
exports: `AccountOperations` of iam/account, `TenantsService` of
iam/tenants). The others are their module's: a `<name>.commands.ts` in
`modules/ops`, `settings`, `notifications`, `encryption-admin` and
`tenant-move`, listed in that module's providers. nest-commander finds
every provider marked `@Command()` in the app, so `CliModule` names no
module of `src/modules`, and `pnpm module:remove` takes a module's commands
with it. A module's commands are built on
[iam/ops-cli](../iam/ops-cli/README.md) (the plan, the question, the
`system:ops` job, the tenant or account a command names).

Tests: `accounts.e2e-spec.ts` (the plans), `cli.module.e2e-spec.ts` (every
command, its arguments and options, found); a module's commands are tested in
that module's e2e spec.
