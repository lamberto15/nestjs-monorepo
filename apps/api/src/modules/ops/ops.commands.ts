import { Injectable } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import { SystemContext } from '../../iam/access/system-context.js';
import {
  type AuditEntry,
  AuditService,
} from '../../iam/audit/audit.service.js';
import {
  carryOut,
  type ChangeOptions,
  Confirmer,
  YES,
} from '../../iam/ops-cli/confirm.js';
import { OPS_JOB } from '../../iam/ops-cli/ops-cli.jobs.js';
import { OpsCliService } from '../../iam/ops-cli/ops-cli.service.js';
import type { Operator } from '../../iam/ops-cli/operator.js';
import { by, CliError, dateOf, type Plan } from '../../iam/ops-cli/plan.js';
import { OpsBacklog } from './ops.backlog.js';
import { OpsDiagnostics } from './ops.diagnostics.js';
import { OpsService } from './ops.service.js';

/**
 * The operators' commands over the background work (`pnpm ops`,
 * iam/ops-cli): queues, dead letters, the integrations, the backlog.
 */

@Command({
  name: 'queue:list',
  description: 'List the queues: state and counts',
})
@Injectable()
export class QueueListCommand extends CommandRunner {
  constructor(private readonly ops: OpsService) {
    super();
  }
  async run() {
    for (const queue of await this.ops.queueStates()) {
      const { waiting, active, delayed, failed } = queue.counts;
      console.log(
        `${queue.name.padEnd(28)} ${queue.paused ? 'PAUSED ' : 'running'}  workers ${queue.workers}  waiting ${waiting}  active ${active}  delayed ${delayed}  failed ${failed}`,
      );
    }
  }
}

/** A queue or dead-letter command: the change is the service's, its audit entry the route's (OpsActions). */
@Injectable() // The constructor's types, which the commands inherit.
abstract class OpsChange extends CommandRunner {
  constructor(
    protected readonly ops: OpsService,
    protected readonly confirmer: Confirmer,
    private readonly system: SystemContext,
    private readonly audit: AuditService,
  ) {
    super();
  }
  @Option(YES) parseYes() {
    return true;
  }
  /** The entry as `system:ops`, naming the operator. */
  protected record(operator: Operator, entry: AuditEntry) {
    return this.system.run(
      OPS_JOB,
      (system) =>
        this.audit.record(system, {
          ...entry,
          details: { ...entry.details, ...by(operator) },
        }),
      { tenantId: null },
    );
  }
}

/** A queue's command: the plan is one line; `apply` returns the entry's details, if any. */
abstract class QueueChange extends OpsChange {
  protected async change(
    name: string,
    options: ChangeOptions,
    summary: string,
    action: string,
    apply: () => Promise<Record<string, unknown> | void>,
  ) {
    this.ops.queue(name); // a 404 before asking
    await carryOut(
      this.confirmer,
      {
        summary: [summary],
        apply: async (operator) => {
          const details = (await apply()) ?? undefined;
          await this.record(operator, {
            action,
            targetType: 'queue',
            targetId: name,
            details,
          });
        },
      },
      options,
    );
    console.log('Done.');
  }
}

@Command({
  name: 'queue:pause',
  arguments: '<name>',
  description: 'Pause a queue for every worker',
})
@Injectable()
export class QueuePauseCommand extends QueueChange {
  run([name]: string[], options: ChangeOptions) {
    return this.change(
      name!,
      options,
      `Pause the queue "${name}": its jobs wait, running ones finish.`,
      'ops.queue-paused',
      async () => {
        await this.ops.pause(name!);
      },
    );
  }
}

@Command({
  name: 'queue:resume',
  arguments: '<name>',
  description: 'Resume a paused queue',
})
@Injectable()
export class QueueResumeCommand extends QueueChange {
  run([name]: string[], options: ChangeOptions) {
    return this.change(
      name!,
      options,
      `Resume the queue "${name}".`,
      'ops.queue-resumed',
      async () => {
        await this.ops.resume(name!);
      },
    );
  }
}

@Command({
  name: 'queue:retry-failed',
  arguments: '<name>',
  description: "Run a queue's failed jobs again",
})
@Injectable()
export class QueueRetryCommand extends QueueChange {
  run([name]: string[], options: ChangeOptions) {
    return this.change(
      name!,
      options,
      `Run the failed jobs of "${name}" again.`,
      'ops.queue-failed-retried',
      async () => ({ retried: await this.ops.retryFailed(name!) }),
    );
  }
}

@Command({
  name: 'dead-letter:list',
  description: 'List the outbox dead letters, newest first',
})
@Injectable()
export class DeadLetterListCommand extends CommandRunner {
  constructor(private readonly ops: OpsService) {
    super();
  }
  async run() {
    for (const letter of await this.ops.listDeadLetters({
      limit: 50,
      offset: 0,
    })) {
      console.log(
        `${letter.id}  ${letter.failedAt}  ${letter.topic}  ${letter.reason}  ${letter.lastError ?? ''}`,
      );
    }
  }
}

/** Retry and discard take ids, or `--all`. */
abstract class DeadLetterChange extends OpsChange {
  @Option({
    flags: '--all',
    description: 'every dead letter (when no id is given)',
  })
  parseAll() {
    return true;
  }
  protected target(ids: string[], options: ChangeOptions) {
    if (ids.length === 0 && !options.all) {
      throw new Error('Give dead letter ids, or --all.');
    }
    return ids.length ? { ids } : {};
  }
}

@Command({
  name: 'dead-letter:retry',
  arguments: '[ids...]',
  description: 'Move dead letters back to the outbox with a fresh retry budget',
})
@Injectable()
export class DeadLetterRetryCommand extends DeadLetterChange {
  async run(ids: string[], options: ChangeOptions) {
    const target = this.target(ids, options);
    const retried = await carryOut(
      this.confirmer,
      {
        summary: [`Retry ${ids.length || 'every'} dead letter(s).`],
        apply: async (operator) => {
          const retried = await this.ops.retryDeadLetters(target);
          await this.record(operator, {
            action: 'ops.dead-letters-retried',
            details: { ids: target.ids ?? 'all', retried },
          });
          return retried;
        },
      },
      options,
    );
    console.log(`Retried ${retried}.`);
  }
}

@Command({
  name: 'dead-letter:discard',
  arguments: '[ids...]',
  description: 'Delete dead letters for good',
})
@Injectable()
export class DeadLetterDiscardCommand extends DeadLetterChange {
  async run(ids: string[], options: ChangeOptions) {
    const target = this.target(ids, options);
    const discarded = await carryOut(
      this.confirmer,
      {
        summary: [`Delete ${ids.length || 'every'} dead letter(s) for good.`],
        apply: async (operator) => {
          const discarded = await this.ops.discardDeadLetters(target);
          await this.record(operator, {
            action: 'ops.dead-letters-discarded',
            details: { ids: target.ids ?? 'all', discarded },
          });
          return discarded;
        },
      },
      options,
    );
    console.log(`Discarded ${discarded}.`);
  }
}

@Command({
  name: 'diagnostics',
  description:
    'Show the integrations (database, Redis, workers, mail, storage…): state and driver; --test probes them safely',
})
@Injectable()
export class DiagnosticsCommand extends CommandRunner {
  constructor(private readonly diagnostics: OpsDiagnostics) {
    super();
  }
  async run(_args: string[], options: { test?: boolean }) {
    for (const item of await this.diagnostics.overview()) {
      let line = [
        item.name.padEnd(10),
        item.state.padEnd(12),
        (item.driver ?? '-').padEnd(12),
        item.detail ?? '',
      ]
        .join('  ')
        .trimEnd();
      if (options.test && item.testable) {
        const result = await this.diagnostics.test(item.name);
        line += `\n  test: ${result.ok ? 'ok' : `FAILED ${result.detail}`} (${result.durationMs} ms)`;
        if (!result.ok) process.exitCode = 1;
      } else if (item.state === 'unavailable') {
        process.exitCode = 1;
      }
      console.log(line);
    }
  }
  @Option({
    flags: '-t, --test',
    description:
      'also run the safe tests (SMTP connect and QUIT, a storage probe file written, read and deleted)',
  })
  parseTest() {
    return true;
  }
}

/** Which backlog a command acts on: one tenant (id or slug) or all of them. */
export interface BacklogOptions {
  tenant?: string;
  global?: boolean;
  topic?: string;
  template?: string;
  before?: string;
}

/**
 * The `backlog:*` commands: their scope options, and their plans over
 * OpsBacklog, applied as `system:ops` with the audit entry naming the
 * operator.
 */
@Injectable()
abstract class BacklogCommand extends CommandRunner {
  constructor(
    private readonly backlog: OpsBacklog,
    private readonly opsCli: OpsCliService,
    private readonly system: SystemContext,
    private readonly audit: AuditService,
    protected readonly confirmer: Confirmer,
  ) {
    super();
  }

  private async scope(options: BacklogOptions) {
    if (Boolean(options.tenant) === Boolean(options.global)) {
      throw new CliError(
        'Name the scope: --tenant <id|slug> or --global (exactly one).',
      );
    }
    const tenant = options.tenant
      ? await this.opsCli.tenant(options.tenant)
      : undefined;
    return {
      tenant,
      scope: {
        ...(tenant ? { tenantId: tenant.id } : { global: true as const }),
        topic: options.topic,
        template: options.template,
        before: dateOf(options.before),
      },
    };
  }

  /** What the backlog commands would touch, counted. */
  async count(options: BacklogOptions) {
    return this.backlog.preview((await this.scope(options)).scope);
  }

  /** Discards or retries the outbox or mail backlog, in batches, audited. */
  async plan(
    action: 'discard' | 'retry',
    target: string,
    options: BacklogOptions,
  ): Promise<Plan<{ count: number; more: boolean }>> {
    if (target !== 'outbox' && target !== 'mail') {
      throw new CliError('The target is outbox or mail.');
    }
    const { tenant, scope } = await this.scope(options);
    const verb = action === 'discard' ? 'Discard' : 'Retry';
    return {
      summary: [
        `${verb} the ${target} backlog of ${tenant ? `tenant "${tenant.slug}"` : 'every tenant'}${scope.topic ? `, topic ${scope.topic}` : ''}${scope.template ? `, mail ${scope.template}` : ''}${scope.before ? `, created before ${scope.before.toISOString()}` : ''}.`,
        action === 'discard'
          ? 'Never touched: what is being delivered now, running jobs, essential mail.'
          : 'Dead letters (outbox) or failed jobs (mail) run again.',
      ],
      apply: async (operator) => {
        const result =
          action === 'discard'
            ? await this.backlog.discard(target, scope)
            : await this.backlog.retry(target, scope);
        await this.system.run(
          OPS_JOB,
          (system) =>
            this.audit.record(system, {
              action: `ops.backlog-${action === 'discard' ? 'discarded' : 'retried'}`,
              targetType: target,
              details: {
                scope: tenant?.slug ?? 'global',
                ...result,
                ...by(operator),
              },
            }),
          { tenantId: tenant?.id ?? null },
        );
        return result;
      },
    };
  }

  @Option({
    flags: '-t, --tenant <tenant>',
    description: "one tenant's outbox backlog (id or slug)",
  })
  parseTenant(value: string) {
    return value;
  }
  @Option({
    flags: '-g, --global',
    description: "every tenant's backlog, and the mail queue",
  })
  parseGlobal() {
    return true;
  }
  @Option({ flags: '--topic <topic>', description: 'only this outbox topic' })
  parseTopic(value: string) {
    return value;
  }
  @Option({
    flags: '--template <mail>',
    description: 'only this mail class (the job name)',
  })
  parseTemplate(value: string) {
    return value;
  }
  @Option({
    flags: '-b, --before <date>',
    description: 'only what was created before this date (ISO 8601)',
  })
  parseBefore(value: string) {
    return value;
  }
  @Option(YES) parseYes() {
    return true;
  }
}

@Command({
  name: 'backlog:count',
  description:
    'Count the outbox and mail backlog of --tenant or --global (a dry run: changes nothing)',
})
@Injectable()
export class BacklogCountCommand extends BacklogCommand {
  async run(_args: string[], options: BacklogOptions) {
    const { outbox, mail } = await this.count(options);
    console.log(
      `Outbox: ${outbox.pending.total} pending, ${outbox.deadLetters.total} dead letter(s), ${outbox.leased} being delivered`,
    );
    for (const [label, part] of [
      ['pending', outbox.pending],
      ['dead', outbox.deadLetters],
    ] as const) {
      for (const group of part.groups) {
        console.log(
          `  ${label.padEnd(8)}  ${String(group.count).padStart(8)}  ${group.topic}`,
        );
      }
    }
    if (mail) {
      console.log(`Mail queue:${mail.capped ? ' (more than counted)' : ''}`);
      for (const group of mail.groups) {
        console.log(
          `  ${group.state.padEnd(11)}  ${String(group.count).padStart(8)}  ${group.template}${group.essential ? `  (${group.essential} essential: kept)` : ''}`,
        );
      }
    }
  }
}

@Command({
  name: 'backlog:discard',
  arguments: '<target>',
  description:
    'Discard the outbox or mail backlog (target: outbox | mail) of --tenant or --global, in batches; never in-flight or essential, audited',
})
@Injectable()
export class BacklogDiscardCommand extends BacklogCommand {
  async run([target]: string[], options: BacklogOptions & ChangeOptions) {
    const { count } = await carryOut(
      this.confirmer,
      await this.plan('discard', target!, options),
      options,
    );
    console.log(`Discarded ${count}.`);
  }
}

@Command({
  name: 'backlog:retry',
  arguments: '<target>',
  description:
    'Retry the failed backlog (outbox: dead letters; mail: failed jobs) of --tenant or --global, audited',
})
@Injectable()
export class BacklogRetryCommand extends BacklogCommand {
  async run([target]: string[], options: BacklogOptions & ChangeOptions) {
    const { count } = await carryOut(
      this.confirmer,
      await this.plan('retry', target!, options),
      options,
    );
    console.log(`Retried ${count}.`);
  }
}

export const OPS_COMMANDS = [
  QueueListCommand,
  QueuePauseCommand,
  QueueResumeCommand,
  QueueRetryCommand,
  DeadLetterListCommand,
  DeadLetterRetryCommand,
  DeadLetterDiscardCommand,
  DiagnosticsCommand,
  BacklogCountCommand,
  BacklogDiscardCommand,
  BacklogRetryCommand,
];
