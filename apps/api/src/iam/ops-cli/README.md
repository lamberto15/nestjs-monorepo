# iam/ops-cli

What an operator command of `pnpm ops` ([src/cli](../../cli/README.md)) is
built with, so a module can bring its own commands and take them along
when it is removed:

- `plan.ts`: a `Plan` (the summary shown, `apply()` done once), `CliError`
  (a refusal printed as it is, exit code 1), `by(operator)` (the audit
  entry's `details.operator` and `via: 'cli'`), `dateOf()`, the one-time
  password.
- `confirm.ts`: `Confirmer` (shows the plan, asks unless `--yes`, refuses
  without a terminal), `carryOut()` (confirm, then apply as the operator of
  this shell), `YES` (the `-y, --yes` option).
- `ops-cli.jobs.ts`: `OPS_JOB`, the system job `ops` every command acts as
  (`system:ops`, no permission), registered by `OpsCliModule`.
- `OpsCliService`: the tenant (id or slug) and the account (address) a
  command names, read in no tenant; a `CliError` when there is none.
- `operator.ts`: the operator, the OS user and host of the shell.

## A module's commands

A `<name>.commands.ts` in the module: nest-commander's `@Command()`
classes, listed in the module's providers; the module imports
`OpsCliModule` (which also exports AccessModule, for `SystemContext`).
nest-commander finds every provider marked `@Command()` in the app, so
nothing in src/cli names the module. The command's plan is a public
method its e2e spec calls (`plan()`), as `run()` does after the question.

```ts
@Command({ name: 'thing:reset', arguments: '<tenant>', description: '…' })
@Injectable()
export class ThingResetCommand extends CommandRunner {
  constructor(private readonly opsCli: OpsCliService, private readonly confirmer: Confirmer, …) { super(); }
  async run([ref]: string[], options: ChangeOptions) {
    await carryOut(this.confirmer, await this.plan(ref!), options);
  }
  async plan(ref: string): Promise<Plan<void>> { … }
  @Option(YES) parseYes() { return true; }
}
```

The API and the worker build the commands too (they are providers) and
never run them: `InquirerService`, nest-commander's prompts, is there only
in `pnpm ops`, so `Confirmer` takes it as optional.

## Tests

`confirm.spec.ts`, `operator.spec.ts`; the lookups through the commands'
e2e specs (src/cli and the modules').
