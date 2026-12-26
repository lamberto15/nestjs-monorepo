import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { tenancyConfig } from '../../core/tenancy/tenancy.config.js';
import { AuditModule } from '../../iam/audit/audit.module.js';
import { OpsCliModule } from '../../iam/ops-cli/ops-cli.module.js';
import { PersonalDataModule } from '../../iam/personal-data/personal-data.module.js';
import { TenantsModule } from '../../iam/tenants/tenants.module.js';
import { TENANT_MOVE_COMMANDS } from './tenant-move.commands.js';
import { TenantMoveService } from './tenant-move.service.js';

/**
 * Moving one tenant from a shared server to a server of its own
 * (README.md). No routes: its operator commands (`pnpm ops tenant:*`,
 * tenant-move.commands.ts) drive `TenantMoveService`, which it exports.
 * Uses the app's disk (StorageModule) and encryption keys
 * (EncryptionModule), both global.
 */
@Module({
  imports: [
    ConfigModule.forFeature(tenancyConfig),
    // The modules' rows outside their tables (`@TenantStore()`).
    DiscoveryModule,
    AuditModule,
    OpsCliModule,
    PersonalDataModule,
    TenantsModule,
  ],
  providers: [TenantMoveService, ...TENANT_MOVE_COMMANDS],
  exports: [TenantMoveService],
})
export class TenantMoveModule {}
