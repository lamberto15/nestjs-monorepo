import { Injectable } from '@nestjs/common';
import { Command, CommandRunner, Option } from 'nest-commander';
import {
  carryOut,
  type ChangeOptions,
  Confirmer,
  YES,
} from '../iam/ops-cli/confirm.js';
import type { OneTimePassword } from '../iam/ops-cli/plan.js';
import { Accounts } from './accounts.service.js';

function showPassword({ email, password }: OneTimePassword) {
  console.log(
    `\nOne-time password for ${email}, shown once (the user changes it after signing in):\n\n  ${password}\n`,
  );
}

@Injectable()
abstract class Changing extends CommandRunner {
  constructor(
    protected readonly accounts: Accounts,
    protected readonly confirmer: Confirmer,
  ) {
    super();
  }

  @Option(YES) parseYes() {
    return true;
  }
}

// Tenants and accounts

@Command({ name: 'tenant:list', description: 'List the tenants' })
@Injectable()
export class TenantListCommand extends CommandRunner {
  constructor(private readonly accounts: Accounts) {
    super();
  }
  async run() {
    for (const tenant of await this.accounts.tenantList()) {
      console.log(
        [
          tenant.id,
          tenant.slug.padEnd(24),
          `${tenant.members} members`.padEnd(12),
          tenant.active ? 'active' : 'inactive',
          ...(tenant.frozen ? ['frozen'] : []),
        ].join('  '),
        `  ${tenant.name}`,
      );
    }
  }
}

@Command({
  name: 'tenant:create',
  arguments: '<slug>',
  description:
    'Create a tenant with its first administrator (a new account gets a one-time password)',
})
@Injectable()
export class TenantCreateCommand extends Changing {
  async run([slug]: string[], options: ChangeOptions) {
    if (!options.admin) {
      throw new Error('Name the administrator: --admin <email>.');
    }
    const { administrator } = await carryOut(
      this.confirmer,
      this.accounts.tenantCreate(slug!, {
        name: options.name,
        admin: options.admin,
      }),
      options,
    );
    console.log(`Created the tenant "${slug}".`);
    if (administrator.password) {
      showPassword(administrator.password);
    }
  }
  @Option({
    flags: '-n, --name <name>',
    description: "the tenant's name (default: its slug)",
  })
  parseName(value: string) {
    return value;
  }
  @Option({
    flags: '-a, --admin <email>',
    description: "the first administrator's address",
  })
  parseAdmin(value: string) {
    return value;
  }
}

@Command({
  name: 'admin:create',
  arguments: '<email>',
  description:
    'Make an account an administrator of a tenant (a new account gets a one-time password)',
})
@Injectable()
export class AdminCreateCommand extends Changing {
  async run([email]: string[], options: ChangeOptions) {
    if (!options.tenant) {
      throw new Error('Name the tenant: --tenant <id|slug>.');
    }
    const plan = await this.accounts.adminCreate(email!, {
      tenant: options.tenant,
      name: options.name,
    });
    const result = await carryOut(this.confirmer, plan, options);
    if (!result.changed) {
      console.log(
        `${email} is an administrator of "${result.tenant}" already: nothing changed.`,
      );
      return;
    }
    console.log(`${email} is now an administrator of "${result.tenant}".`);
    if (result.password) {
      showPassword(result.password);
    }
  }
  @Option({ flags: '-t, --tenant <tenant>', description: 'tenant id or slug' })
  parseTenant(value: string) {
    return value;
  }
  @Option({ flags: '-n, --name <name>', description: "a new account's name" })
  parseName(value: string) {
    return value;
  }
}

@Command({
  name: 'user:reset-password',
  arguments: '<email>',
  description: 'Set a one-time password and sign the account out everywhere',
})
@Injectable()
export class ResetPasswordCommand extends Changing {
  async run([email]: string[], options: ChangeOptions) {
    showPassword(
      await carryOut(
        this.confirmer,
        await this.accounts.resetPassword(email!),
        options,
      ),
    );
  }
}

@Command({
  name: 'user:remove-mfa',
  arguments: '<email>',
  description: "Remove an account's authenticator and recovery codes",
})
@Injectable()
export class RemoveMfaCommand extends Changing {
  async run([email]: string[], options: ChangeOptions) {
    await carryOut(
      this.confirmer,
      await this.accounts.removeMfa(email!),
      options,
    );
    console.log(`Two-factor removed from ${email}.`);
  }
}

@Command({
  name: 'user:unlock',
  arguments: '<email>',
  description: 'Clear the failed second-factor attempts of an account',
})
@Injectable()
export class UnlockCommand extends Changing {
  async run([email]: string[], options: ChangeOptions) {
    const { failures } = await carryOut(
      this.confirmer,
      await this.accounts.unlock(email!),
      options,
    );
    console.log(`Cleared ${failures} failed attempt(s) of ${email}.`);
  }
}

@Command({
  name: 'user:list',
  arguments: '<tenant>',
  description: "List a tenant's users (id or slug): roles, two-factor",
})
@Injectable()
export class UserListCommand extends CommandRunner {
  constructor(private readonly accounts: Accounts) {
    super();
  }
  async run([tenant]: string[]) {
    const { members } = await this.accounts.userList(tenant!);
    for (const member of members) {
      console.log(
        [
          member.email.padEnd(36),
          (member.roles.join(',') || '-').padEnd(24),
          member.mfa ? 'mfa' : '   ',
          member.accountActive && member.membershipActive
            ? 'active'
            : 'INACTIVE',
        ].join('  '),
      );
    }
  }
}

/**
 * The CLI's own commands, over iam's accounts and tenants. A module's
 * commands are its own providers (`<name>.commands.ts`), found where
 * nest-commander finds these: among the app's providers.
 */
export const COMMANDS = [
  TenantListCommand,
  TenantCreateCommand,
  AdminCreateCommand,
  ResetPasswordCommand,
  RemoveMfaCommand,
  UnlockCommand,
  UserListCommand,
];
