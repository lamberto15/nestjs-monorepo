import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ConfirmQuestions, Confirmer } from './confirm.js';
import { OPS_CLI_PERMISSIONS } from './ops-cli.jobs.js';
import { OpsCliRepository } from './ops-cli.repository.js';
import { OpsCliService } from './ops-cli.service.js';

/**
 * What a module's operator commands are built with (README.md): the
 * `system:ops` principal they act as, the question they ask, the tenant or
 * account they name (and AccessModule, for SystemContext). A module imports
 * it beside its `<name>.commands.ts`; `pnpm ops` finds the commands
 * (src/cli).
 */
@Module({
  imports: [AccessModule, AccessModule.forFeature(OPS_CLI_PERMISSIONS)],
  providers: [Confirmer, ConfirmQuestions, OpsCliService, OpsCliRepository],
  exports: [AccessModule, Confirmer, OpsCliService],
})
export class OpsCliModule {}
