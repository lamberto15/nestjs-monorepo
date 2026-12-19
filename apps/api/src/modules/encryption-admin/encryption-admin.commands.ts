import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import {
  carryOut,
  type ChangeOptions,
  Confirmer,
  YES,
} from '../../iam/ops-cli/confirm.js';
import { EncryptionAdminService } from './encryption-admin.service.js';

/** The encryption keys' operator commands (`pnpm ops keys:*`, iam/ops-cli). */

@Command({
  name: 'keys:generate',
  description:
    'Print a new key for DATA_ENCRYPTION_KEYS or BLIND_INDEX_KEYS (put it first, keep the old ones)',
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
  description: 'Which encrypted rows are still on an old key',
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
    for (const column of status.columns) {
      console.log(
        `${column.column.padEnd(40)} ${column.staleRows} on an old key`,
      );
    }
    console.log(
      status.upToDate
        ? 'Up to date: the old keys may leave.'
        : 'Not up to date: run keys:reencrypt.',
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
          'Rewrite every encrypted row still on an old key under the current keys.',
        ],
        apply: () => this.encryption.runNow(),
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
