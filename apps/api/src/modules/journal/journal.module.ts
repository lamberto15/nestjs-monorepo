import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../../iam/audit/audit.module.js';
import { RECORD } from '../records/record-extension.js';
import type { RecordDeclaration } from '../records/record.js';
import { RecordsModule } from '../records/records.module.js';
import { journalConfig } from './journal.config.js';
import { journalController } from './journal.controller.js';
import { JournalExtension } from './journal.extension.js';
import { JournalRepository } from './journal.repository.js';
import { JournalRetentionJob } from './journal.retention.job.js';
import { JournalService } from './journal.service.js';

/** The service and the nightly retention, once for every record that has a journal. */
@Module({
  imports: [ConfigModule.forFeature(journalConfig), RecordsModule, AuditModule],
  providers: [JournalService, JournalRepository, JournalRetentionJob],
  exports: [JournalService],
})
class JournalCoreModule {}

/**
 * A journal on a record type (README.md): `JournalModule.forRecord(NOTE)` in
 * the feature module's imports. Its routes come with it, and JournalService
 * for the feature's own code (`append()`).
 */
@Module({})
export class JournalModule {
  static forRecord(record: RecordDeclaration): DynamicModule {
    return {
      module: JournalModule,
      imports: [RecordsModule, JournalCoreModule],
      controllers: [journalController(record)],
      providers: [{ provide: RECORD, useValue: record }, JournalExtension],
      exports: [JournalCoreModule],
    };
  }
}
