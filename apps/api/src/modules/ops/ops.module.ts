import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { queuesConfig } from '../../core/queues/queues.config.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { AuditModule } from '../../iam/audit/audit.module.js';
import { OpsCliModule } from '../../iam/ops-cli/ops-cli.module.js';
import { OpsActions } from './ops.actions.js';
import { OpsBacklog } from './ops.backlog.js';
import { OPS_COMMANDS } from './ops.commands.js';
import { OpsController } from './ops.controller.js';
import {
  MailDiagnostic,
  OpsDiagnostics,
  WorkersDiagnostic,
} from './ops.diagnostics.js';
import { OpsEventStream } from './ops.events.js';
import { OPS_PERMISSIONS } from './ops.permissions.js';
import { OpsPolicy } from './ops.policy.js';
import { OpsRepository } from './ops.repository.js';
import { OpsService } from './ops.service.js';

/**
 * The operators' routes and `pnpm ops` commands over the background work
 * (README.md): queues and their jobs, the outbox and its dead letters,
 * workflows. Needs
 * QueuesModule, SharedOutboxModule and SharedWorkflowsModule (global),
 * AuthModule and AccessModule.
 */
@Module({
  imports: [
    AccessModule.forFeature(OPS_PERMISSIONS),
    AuditModule,
    OpsCliModule,
    DiscoveryModule,
    ConfigModule.forFeature(queuesConfig),
  ],
  controllers: [OpsController],
  providers: [
    OpsService,
    OpsPolicy,
    OpsBacklog,
    OpsRepository,
    OpsActions,
    OpsDiagnostics,
    OpsEventStream,
    MailDiagnostic,
    WorkersDiagnostic,
    ...OPS_COMMANDS,
  ],
  exports: [OpsService, OpsBacklog, OpsDiagnostics],
})
export class OpsModule {}
