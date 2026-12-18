import { Module } from '@nestjs/common';
import { AppModule } from '../app.module.js';
import { AccountModule } from '../iam/account/account.module.js';
import { AuditModule } from '../iam/audit/audit.module.js';
import { OpsCliModule } from '../iam/ops-cli/ops-cli.module.js';
import { TenantsModule } from '../iam/tenants/tenants.module.js';
import { Accounts } from './accounts.service.js';
import { COMMANDS } from './commands.js';

/**
 * The app plus the CLI's own commands (accounts and tenants, over iam):
 * what `pnpm ops` boots (run.ts), never the API or the worker. It names no
 * module of src/modules: nest-commander finds every provider marked
 * `@Command()` in the app, so a module's commands (`<name>.commands.ts`,
 * its own providers) come and go with it.
 */
@Module({
  imports: [AppModule, OpsCliModule, AuditModule, AccountModule, TenantsModule],
  providers: [Accounts, ...COMMANDS],
})
export class CliModule {}
