# Operator commands

What a `pnpm ops` command is built with, so a module can bring its own commands and take them along when removed.

## What it does

- **Plan, then confirm:** a command shows what it will do and asks before doing it. `-y, --yes` skips the question.
- **No terminal:** without `--yes` it refuses instead of hanging or guessing.
- **Refusals:** a `CliError` is printed as it is, with exit code 1.
- **Actor:** commands act as the system principal `system:ops`, which holds no permissions.
- **Audit:** `by(operator)` adds the OS user and host, and `via: 'cli'`, to an audit entry's details.
- **Output:** the plan is printed to stdout, not through the app's logger.

## Use it

Add `<name>.commands.ts` to your module, list the classes in its providers, and import `OpsCliModule`. Nothing in `src/cli` names your module.

```ts
import { Injectable } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import {
  carryOut,
  type ChangeOptions,
  Confirmer,
  YES,
} from '../../iam/ops-cli/confirm.js';
import { OpsCliService } from '../../iam/ops-cli/ops-cli.service.js';
import type { Plan } from '../../iam/ops-cli/plan.js';

@Command({ name: 'invoices:reset', arguments: '<tenant>', description: '…' })
@Injectable()
export class InvoicesResetCommand extends CommandRunner {
  constructor(
    private readonly opsCli: OpsCliService,
    private readonly confirmer: Confirmer,
  ) {
    super();
  }

  async run([ref]: string[], options: ChangeOptions) {
    await carryOut(this.confirmer, await this.plan(ref!), options);
  }

  async plan(ref: string): Promise<Plan<void>> {
    const tenant = await this.opsCli.tenant(ref);
    return {
      summary: [`Reset the invoices of ${tenant.slug}.`],
      apply: async (operator) => {
        // the change, audited with by(operator)
      },
    };
  }

  @Option(YES)
  parseYes() {
    return true;
  }
}
```

Keep `plan()` public so a test can call it without the question.

**Helpers:**

- `OpsCliService`: `tenant(idOrSlug)`, `userByEmail(address)`, `email(input)` and `tenantIds()`. A missing tenant or account is a `CliError`.
- `plan.ts`: `CliError`, `by(operator)`, `dateOf(text)` for ISO 8601 options, and `oneTimePassword()`.
- `OpsCliModule` also exports `AccessModule`, for `SystemContext`, with the job `OPS_JOB` from `ops-cli.jobs.ts`.

## Limits

- The API and worker build command classes too, as providers, but never run them. Only `pnpm ops` has the prompt.
- The commands themselves are listed in [src/cli](../../cli/README.md).

## Remove it

`pnpm module:remove ops-cli` (a dry run; `--apply` does it) refuses: the operator CLI in `src/cli` is built on it, so keep it. Modules that use it are encryption-admin, notifications, ops, settings and tenant-move ([removing a module](../../../../../docs/removing-a-module.md)).
