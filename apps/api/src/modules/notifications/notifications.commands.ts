import { Injectable } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import { SystemContext } from '../../iam/access/system-context.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  carryOut,
  type ChangeOptions,
  Confirmer,
  YES,
} from '../../iam/ops-cli/confirm.js';
import { OPS_JOB } from '../../iam/ops-cli/ops-cli.jobs.js';
import { OpsCliService } from '../../iam/ops-cli/ops-cli.service.js';
import { by, dateOf, type Plan } from '../../iam/ops-cli/plan.js';
import { NotificationsService } from './notifications.service.js';

/** Rows one settle pass takes: bounded statements, however big the backlog. */
const SETTLE_CHUNK = 1_000;

/** `pnpm ops notifications:settle` (iam/ops-cli): a flooded person's backlog dropped. */
@Command({
  name: 'notifications:settle',
  arguments: '<email>',
  description:
    "Drop a user's undelivered notification backlog (no push or mail), leaving mandatory types",
})
@Injectable()
export class NotificationsSettleCommand extends CommandRunner {
  constructor(
    private readonly opsCli: OpsCliService,
    private readonly system: SystemContext,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly confirmer: Confirmer,
  ) {
    super();
  }

  async run([email]: string[], options: ChangeOptions) {
    const result = await carryOut(
      this.confirmer,
      await this.plan(email!, options),
      options,
    );
    console.log(
      `Settled ${email}: ${result.messages} message(s) deleted, ${result.notifications} notification(s) marked delivered and read.`,
    );
  }

  /**
   * Drops a person's undelivered notification backlog in every tenant (a
   * person's notifications are per tenant): no push, mail or webhook goes
   * out for it; mandatory types stay.
   */
  async plan(
    emailInput: string,
    options: { before?: string },
  ): Promise<Plan<{ messages: number; notifications: number }>> {
    const user = await this.opsCli.userByEmail(emailInput);
    const recipient = `user:${user.id}`;
    const before = dateOf(options.before);
    const tenantIds = await this.opsCli.tenantIds();
    const found = { messages: 0, notifications: 0 };
    for (const tenantId of tenantIds) {
      const part = await this.system.run(
        OPS_JOB,
        () => this.notifications.backlog(recipient, before),
        { tenantId },
      );
      found.messages += part.messages;
      found.notifications += part.notifications;
    }
    return {
      summary: [
        `Delete ${found.messages} pending delivery message(s) of ${user.email}${before ? ` created before ${before.toISOString()}` : ''}, and mark ${found.notifications} notification(s) delivered and read: no push or mail goes out for them.`,
        'Mandatory (security) notification types are not touched.',
      ],
      apply: async (operator) => {
        const settled = { messages: 0, notifications: 0 };
        for (const tenantId of tenantIds) {
          for (;;) {
            const chunk = await this.system.run(
              OPS_JOB,
              () => this.notifications.settle(recipient, before, SETTLE_CHUNK),
              { tenantId },
            );
            settled.messages += chunk.messages;
            settled.notifications += chunk.notifications;
            if (chunk.notifications === 0) break;
          }
        }
        await this.system.run(
          OPS_JOB,
          (system) =>
            this.audit.record(system, {
              action: 'ops.notifications-settled',
              targetType: 'user',
              targetId: user.id,
              details: {
                ...settled,
                ...(before && { before }),
                ...by(operator),
              },
            }),
          { tenantId: null },
        );
        return settled;
      },
    };
  }

  @Option({
    flags: '-b, --before <date>',
    description: 'only those created before this date (ISO 8601); default all',
  })
  parseBefore(value: string) {
    return value;
  }
  @Option(YES) parseYes() {
    return true;
  }
}
