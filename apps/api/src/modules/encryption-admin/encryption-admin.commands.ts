import { randomBytes } from 'node:crypto';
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
import { by } from '../../iam/ops-cli/plan.js';
import { EncryptionAdminService } from './encryption-admin.service.js';

/** The encryption keys' operator commands (`pnpm ops keys:*`, iam/ops-cli). */

@Command({
  name: 'keys:generate',
  description:
    'Print a new key for DATA_ENCRYPTION_KEYS or BLIND_INDEX_KEYS (add it last, and put it first in the next deploy: docs/encryption-keys.md)',
})
@Injectable()
export class KeyGenerateCommand extends CommandRunner {
  run() {
    console.log(randomBytes(32).toString('base64'));
    return Promise.resolve();
  }
}

@Command({
  name: 'keys:status',
  description:
    'Which encrypted rows are still on an old key, and whether the old keys may leave',
})
@Injectable()
export class KeyStatusCommand extends CommandRunner {
  constructor(private readonly encryption: EncryptionAdminService) {
    super();
  }
  async run() {
    const status = await this.encryption.status();
    console.log(
      `data key ${status.dataKeyId ?? '-'}, index key ${status.indexKeyId ?? '-'}`,
    );
    for (const { column, staleRows, clearRows, waitsFor } of status.columns) {
      console.log(
        `${column.padEnd(40)} ${staleRows} on an old key` +
          (staleRows > 0 && waitsFor ? `, waiting for ${waitsFor}` : '') +
          (clearRows > 0 ? `, ${clearRows} in the clear, to seal` : ''),
      );
    }
    console.log(
      status.upToDate
        ? 'Up to date: every row is under the first key, the others may leave.'
        : status.columns.some((entry) => entry.staleRows > 0 && !entry.waitsFor)
          ? 'Not up to date: run keys:reencrypt, and keep the old keys.'
          : 'Not yet: keep the old keys until the rows that wait are gone.',
    );
  }
}

@Command({
  name: 'keys:reencrypt',
  description: 'Move every row to the current keys now, in this process',
})
@Injectable()
export class KeyReencryptCommand extends CommandRunner {
  constructor(
    private readonly encryption: EncryptionAdminService,
    private readonly confirmer: Confirmer,
    private readonly system: SystemContext,
    private readonly audit: AuditService,
  ) {
    super();
  }
  @Option(YES) parseYes() {
    return true;
  }
  async run(_: string[], options: ChangeOptions) {
    const result = await carryOut(
      this.confirmer,
      {
        summary: [
          'Rewrite every encrypted row still on an old key under the current keys (keys:status then says whether the old ones may leave).',
        ],
        apply: async (operator) => {
          const done = await this.encryption.runNow();
          // Not the route's `encryption.reencryption-queued`: nothing is queued.
          await this.system.run(
            OPS_JOB,
            (system) =>
              this.audit.record(system, {
                action: 'encryption.reencrypted',
                details: { ...done, ...by(operator) },
              }),
            { tenantId: null },
          );
          return done;
        },
      },
      options,
    );
    console.log(`Rewrote ${result.rewritten}, ${result.failed} did not open.`);
  }
}

export const ENCRYPTION_ADMIN_COMMANDS = [
  KeyGenerateCommand,
  KeyStatusCommand,
  KeyReencryptCommand,
];
