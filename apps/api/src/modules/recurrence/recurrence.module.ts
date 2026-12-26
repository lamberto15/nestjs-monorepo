import { AuthorizationService } from '@nestjs/authorization';
import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DiscoveryModule } from '@nestjs/core';
import { DEFAULT_JOB_OPTIONS } from '../../core/queues/queues.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { AuditModule } from '../../iam/audit/audit.module.js';
import { CalendarsModule } from '../calendars/calendars.module.js';
import { recordValues, type RecordDeclaration } from '../records/record.js';
import { RecordsModule } from '../records/records.module.js';
import { Records } from '../records/records.service.js';
import { recurrenceConfig } from './recurrence.config.js';
import { RecurrenceController } from './recurrence.controller.js';
import { RECURRENCE_PERMISSIONS } from './recurrence.permissions.js';
import { RecurrenceProcessor } from './recurrence.processor.js';
import { RecurrenceRepository } from './recurrence.repository.js';
import { RecurrenceRetentionJob } from './recurrence.retention.job.js';
import { RecurrenceScheduler } from './recurrence.scheduler.js';
import {
  RECORD_SCHEDULE_QUEUE,
  RecurrenceService,
} from './recurrence.service.js';
import {
  ScheduleTargetRegistration,
  type ScheduleTarget,
  ScheduleTargets,
} from './recurrence.targets.js';
import { RecurrencePersonalData } from './recurrence.personal-data.js';

/**
 * Recurring record schedules (README.md): the routes under
 * /record-schedules, the `record-schedules` queue and its processor, the
 * scheduler. A module whose records can be scheduled declares them in its
 * own imports, `RecurrenceModule.forFeature({ … })`. Needs QueuesModule,
 * SharedLocksModule, AuthModule (global) and the tenancy and database
 * modules.
 */
@Module({
  imports: [
    AccessModule.forFeature(RECURRENCE_PERMISSIONS),
    AuditModule,
    CalendarsModule,
    ConfigModule.forFeature(recurrenceConfig),
    DiscoveryModule,
    BullModule.registerQueue({
      name: RECORD_SCHEDULE_QUEUE,
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    }),
  ],
  controllers: [RecurrenceController],
  providers: [
    ScheduleTargets,
    RecurrenceService,
    RecurrenceRepository,
    RecurrenceProcessor,
    RecurrenceScheduler,
    RecurrenceRetentionJob,
    RecurrencePersonalData,
  ],
})
export class RecurrenceModule {
  /**
   * A kind of record a schedule may create (ScheduleTarget). Import it in the
   * module that owns the records; ScheduleTargets finds every declaration at
   * startup.
   */
  static forFeature(target: ScheduleTarget): DynamicModule {
    return {
      module: RecurrenceFeatureModule,
      providers: [
        {
          provide: ScheduleTargetRegistration,
          useValue: new ScheduleTargetRegistration(target),
        },
      ],
    };
  }

  /**
   * Makes a record schedulable (README.md): a schedule's `target` is the
   * record's path (`invoices`) and its template one create body of the
   * record, its add-ons' keys included. Each occurrence creates the record
   * through its store, as the schedule's owner, so the declaration's rules,
   * the add-ons' hooks, the audit entry and the domain event all apply as
   * for a request.
   *
   * ```ts
   * imports: [RecurrenceModule.forRecord(INVOICE)]
   * ```
   */
  static forRecord(record: RecordDeclaration): DynamicModule {
    return {
      module: RecurringRecordModule,
      imports: [RecordsModule],
      providers: [
        {
          provide: ScheduleTargetRegistration,
          inject: [Records, AuthorizationService],
          useFactory: (records: Records, authorization: AuthorizationService) =>
            new ScheduleTargetRegistration({
              name: record.path,
              subject: record.subject,
              // Read when asked: the records are registered once the app starts.
              get schema() {
                return records.of(record.subject).feature.schemas.create;
              },
              // The feature's policy, as the record's create route asks it.
              allowed: (owner) =>
                authorization.can(
                  records.of(record.subject).feature.policy,
                  'create',
                  owner,
                ),
              check: (owner, row) =>
                records
                  .of(record.subject)
                  .store.assertMayCreate(owner, row as Record<string, unknown>),
              create: (owner, row) =>
                records
                  .of(record.subject)
                  .store.create(
                    owner,
                    recordValues(record, row as Record<string, unknown>),
                    { input: row as Record<string, unknown> },
                  ),
            }),
        },
      ],
    };
  }
}

/** The host of one `RecurrenceModule.forRecord()` registration. */
@Module({})
class RecurringRecordModule {}

/** The host of one `RecurrenceModule.forFeature()` declaration. */
@Module({})
class RecurrenceFeatureModule {}
