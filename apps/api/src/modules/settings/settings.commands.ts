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
import { by, CliError, type Plan } from '../../iam/ops-cli/plan.js';
import { SettingsService } from './settings.service.js';

/** `pnpm ops setting:delete` (iam/ops-cli): out of a bad stored value. */
@Command({
  name: 'setting:delete',
  arguments: '<key>',
  description: "Delete a stored setting value (a tenant's, or the platform's)",
})
@Injectable()
export class SettingDeleteCommand extends CommandRunner {
  constructor(
    private readonly opsCli: OpsCliService,
    private readonly system: SystemContext,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly confirmer: Confirmer,
  ) {
    super();
  }

  async run([key]: string[], options: ChangeOptions) {
    await carryOut(this.confirmer, await this.plan(key!, options), options);
    console.log(`Deleted the stored value of "${key}", if there was one.`);
  }

  /** Removes a stored setting value (a tenant's, or the platform's), audited. */
  async plan(
    key: string,
    where: { tenant?: string; platform?: boolean },
  ): Promise<Plan<void>> {
    if (Boolean(where.tenant) === Boolean(where.platform)) {
      throw new CliError(
        'Name where: --tenant <id|slug> or --platform (exactly one).',
      );
    }
    const tenant = where.tenant
      ? await this.opsCli.tenant(where.tenant)
      : undefined;
    const scope = tenant ? `tenant "${tenant.slug}"` : 'the platform';
    return {
      summary: [
        `Delete the stored value of "${key}" for ${scope}: the next scope's value, or the default, holds again.`,
      ],
      apply: (operator) =>
        this.system.run(
          OPS_JOB,
          async (system) => {
            try {
              if (tenant) {
                await this.settings.unset(system, key, 'tenant', undefined);
              } else {
                await this.settings.unsetPlatform(system, key);
              }
            } catch (error) {
              throw new CliError(
                error instanceof Error ? error.message : String(error),
              );
            }
            await this.audit.record(system, {
              action: 'ops.setting-deleted',
              targetType: 'setting',
              targetId: key,
              details: { scope: tenant?.slug ?? 'platform', ...by(operator) },
            });
          },
          { tenantId: tenant?.id ?? null },
        ),
    };
  }

  @Option({
    flags: '-t, --tenant <tenant>',
    description: 'the tenant (id or slug) whose value to delete',
  })
  parseTenant(value: string) {
    return value;
  }
  @Option({
    flags: '-p, --platform',
    description: "delete the operators' platform-wide value",
  })
  parsePlatform() {
    return true;
  }
  @Option(YES) parseYes() {
    return true;
  }
}
