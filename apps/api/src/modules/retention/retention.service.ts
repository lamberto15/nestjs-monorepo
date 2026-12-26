import { TransactionHost } from '@nestjs-cls/transactional';
import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Queue } from 'bullmq';
import { onceJob } from '../../core/queues/queues.js';
import type { DatabaseTransactions } from '../../core/database/database.js';
import {
  type TenantEnvelope,
  withTenant,
} from '../../core/tenancy/tenant-job.js';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { Principal, SystemPrincipal } from '../../iam/auth/principal.js';
import { RecordPurges } from './record-purge.js';
import {
  RETENTION_EVENTS,
  type RetentionFilesReleasedEvent,
} from './retention.events.js';
import { RETENTION_JOB } from './retention.permissions.js';
import { type RetentionRule, RetentionRules } from './retention.rules.js';
import type { SetRetentionDto } from './retention.schemas.js';
import { RetentionRepository } from './retention.repository.js';

/** The retention queue. */
export const RETENTION_QUEUE = 'retention';

/** Rows purged or anonymised per job: short transactions, short locks. */
export const RETENTION_BATCH = 500;

const DAY = 86_400_000;

/** One batch of one rule; the tenant comes with the envelope. */
export interface RetentionJob {
  /** The rule's name: `note`. */
  rule: string;
  /** When set, runs the per-unit override for this organizational unit. */
  unitId?: string;
  /** The night's UTC day (`2026-11-25`): with the rule and tenant, the run's job ids. */
  day: string;
  /** This batch's place in the run: 0 for the first. */
  batch?: number;
  /** Rows handled by the earlier batches of this run. */
  total?: number;
}

/**
 * A batch's job id, from the work: the tenant, the rule, optional unit, the
 * night and the batch's place. The scheduler run again that night, or a batch
 * retried after it queued its next, queues nothing new.
 */
const retentionJobId = (job: RetentionJob & TenantEnvelope) =>
  `retention-${job.tenantId}-${job.rule}${job.unitId ? `-${job.unitId}` : ''}-${job.day}-${job.batch ?? 0}`;

/** What one batch did. */
export interface RetentionBatch {
  /** Rows purged or anonymised. */
  count: number;
  /** Due rows left alone because of a legal hold (first batch only). */
  held?: number;
  /** Due rows left alone because another row needs them (first batch only). */
  referenced?: number;
  /** Another batch is due. */
  more: boolean;
}

/**
 * Retention (README.md): the declared rules (RetentionRules), each
 * tenant's choice of days, and the work. The work is heavy and destructive,
 * so never in a request: the nightly RetentionScheduler queues one job per
 * tenant and enabled rule, and each job handles one batch of
 * RETENTION_BATCH rows and queues the next.
 *
 * - **Legal holds win:** a held record is left out of the batch's SQL
 *   (`notHeld`), and checked again, locked, inside the batch's transaction.
 *   So is a record a purge can't delete, because another one requires it.
 * - **Resumable:** a purged or anonymised row leaves the rule's condition,
 *   so a job that dies is retried and the next night finds what is left.
 * - **Audited:** each batch's transaction writes `retention.purged` or
 *   `retention.anonymised` as `system:retention`, in the tenant's log; a
 *   tenant's choice is `retention.policy-changed`.
 */
@Injectable()
export class RetentionService {
  private readonly logger = new Logger('Retention');

  constructor(
    private readonly repository: RetentionRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly rules: RetentionRules,
    private readonly purges: RecordPurges,
    private readonly audit: AuditService,
    private readonly tenancy: Tenancy,
    @InjectQueue(RETENTION_QUEUE)
    private readonly queue: Queue<RetentionJob & TenantEnvelope>,
    private readonly emitter: EventEmitter2,
  ) {}

  private find(name: string) {
    const rule = this.rules.find(name);
    if (!rule) {
      throw new NotFoundException(`Retention rule "${name}" not found.`);
    }
    return rule;
  }

  /** The declared rules with this tenant's choice for each. */
  async list() {
    const policies = await this.repository.policies();
    const byRule = new Map(policies.map((policy) => [policy.rule, policy]));
    return {
      items: this.rules.all().map((rule) => {
        const policy = byRule.get(rule.name);
        return {
          name: rule.name,
          label: rule.label,
          subject: rule.subject,
          action: rule.action,
          defaultDays: rule.defaultDays,
          minDays: rule.minDays ?? 1,
          enabled: policy?.enabled ?? false,
          days: policy?.days ?? rule.defaultDays,
          lastRunAt: policy?.lastRunAt?.toISOString() ?? null,
          lastCount: policy?.lastCount ?? null,
          supportsUnits: Boolean(rule.unitColumn),
        };
      }),
    };
  }

  /** The days a rule may not go below, as a 400 `validation_failed`. */
  private assertDays(rule: RetentionRule, days: number | undefined) {
    const minimum = rule.minDays ?? 1;
    if (days !== undefined && days < minimum) {
      throw new BadRequestException({
        code: 'validation_failed',
        message: 'The request is invalid.',
        errors: [
          {
            path: 'days',
            message: `${rule.label} are kept at least ${minimum} days.`,
          },
        ],
      });
    }
  }

  /** Turns a rule on or off for this tenant, and sets its days (not below the rule's minimum). */
  async set(
    principal: Principal,
    name: string,
    dto: SetRetentionDto,
    ip?: string,
  ) {
    const rule = this.find(name);
    this.assertDays(rule, dto.days);
    await this.txHost.withTransaction(async () => {
      const before = await this.repository.findPolicy(name);
      const days = dto.days ?? before?.days ?? rule.defaultDays;
      await this.repository.savePolicy(name, days, dto.enabled);
      await this.audit.record(principal, {
        action: 'retention.policy-changed',
        targetType: 'retentionRule',
        targetId: name,
        details: {
          from: before ? { enabled: before.enabled, days: before.days } : null,
          to: { enabled: dto.enabled, days },
        },
        ip,
      });
    });
    return (await this.list()).items.find((item) => item.name === name)!;
  }

  private assertSupportsUnits(rule: RetentionRule) {
    if (!rule.unitColumn) {
      throw new BadRequestException({
        code: 'retention_units_unsupported',
        message: `Retention rule "${rule.name}" does not support per-unit overrides.`,
      });
    }
  }

  /** Lists per-unit retention overrides configured for `name`. */
  async listUnits(name: string) {
    const rule = this.find(name);
    this.assertSupportsUnits(rule);
    const rows = await this.repository.unitPolicies(name);
    return {
      items: rows.map((row) => ({
        rule: row.rule,
        unitId: row.unitId,
        enabled: row.enabled,
        days: row.days,
        lastRunAt: row.lastRunAt?.toISOString() ?? null,
        lastCount: row.lastCount ?? null,
      })),
    };
  }

  /** Sets or updates a per-unit retention override for `(name, unitId)`. */
  async setUnit(
    principal: Principal,
    name: string,
    unitId: string,
    dto: SetRetentionDto,
    ip?: string,
  ) {
    const rule = this.find(name);
    this.assertSupportsUnits(rule);
    this.assertDays(rule, dto.days);
    if (!(await this.repository.unitExists(unitId))) {
      throw new UnprocessableEntityException({
        code: 'unit_not_found',
        message: `Organizational unit ${unitId} not found.`,
      });
    }
    await this.txHost.withTransaction(async () => {
      const before = await this.repository.findUnitPolicy(name, unitId);
      const days = dto.days ?? before?.days ?? rule.defaultDays;
      await this.repository.saveUnitPolicy(name, unitId, days, dto.enabled);
      await this.audit.record(principal, {
        action: 'retention.unit-policy-changed',
        targetType: 'retentionRule',
        targetId: name,
        details: {
          unitId,
          from: before ? { enabled: before.enabled, days: before.days } : null,
          to: { enabled: dto.enabled, days },
        },
        ip,
      });
    });
    const saved = await this.repository.findUnitPolicy(name, unitId);
    return {
      rule: saved!.rule,
      unitId: saved!.unitId,
      enabled: saved!.enabled,
      days: saved!.days,
      lastRunAt: saved!.lastRunAt?.toISOString() ?? null,
      lastCount: saved!.lastCount ?? null,
    };
  }

  /** Removes a per-unit override so that unit falls back to the tenant-wide rule. */
  async removeUnit(
    principal: Principal,
    name: string,
    unitId: string,
    ip?: string,
  ) {
    const rule = this.find(name);
    this.assertSupportsUnits(rule);
    await this.txHost.withTransaction(async () => {
      const before = await this.repository.findUnitPolicy(name, unitId);
      if (!before) {
        throw new NotFoundException(
          `No unit retention override for rule "${name}" and unit ${unitId}.`,
        );
      }
      await this.repository.deleteUnitPolicy(name, unitId);
      await this.audit.record(principal, {
        action: 'retention.unit-policy-removed',
        targetType: 'retentionRule',
        targetId: name,
        details: {
          unitId,
          from: { enabled: before.enabled, days: before.days },
        },
        ip,
      });
    });
  }

  /**
   * A dry run: what a run would purge or anonymise in this tenant (or in
   * `unitId`) now, and what a legal hold or another record would keep. `days`
   * tries other days than the ones in force. Changes nothing.
   */
  async preview(name: string, days?: number, unitId?: string) {
    const rule = this.find(name);
    this.assertDays(rule, days);
    if (unitId) {
      this.assertSupportsUnits(rule);
      // A unit without an override is under the tenant's rule, as a run treats it.
      const policy =
        (await this.repository.findUnitPolicy(name, unitId)) ??
        (await this.repository.findPolicy(name));
      const used = days ?? policy?.days ?? rule.defaultDays;
      const before = new Date(Date.now() - used * DAY);
      const counted = await this.repository.countDue(rule, before, { unitId });
      return {
        name,
        unitId,
        days: used,
        before: before.toISOString(),
        ...counted,
      };
    }
    const policy = await this.repository.findPolicy(name);
    const used = days ?? policy?.days ?? rule.defaultDays;
    const before = new Date(Date.now() - used * DAY);
    const excludeUnitIds = rule.unitColumn
      ? await this.repository.overriddenUnitIds(name)
      : undefined;
    const counted = await this.repository.countDue(rule, before, {
      excludeUnitIds,
    });
    return { name, days: used, before: before.toISOString(), ...counted };
  }

  /**
   * Queues a first batch for every tenant's enabled rule (and enabled unit
   * overrides): what the scheduler runs. Returns how many jobs it queued.
   */
  async schedule(now = new Date()): Promise<number> {
    const day = now.toISOString().slice(0, 10);
    const perTenant = await this.tenancy.forEachTenant(
      RETENTION_JOB.key,
      async () => {
        let queued = 0;
        for (const rule of await this.repository.enabledRules()) {
          if (!this.rules.find(rule)) {
            continue; // a rule no longer declared
          }
          const job = withTenant({ rule, day });
          await this.queue.add('batch', job, onceJob(retentionJobId(job)));
          queued++;
        }
        for (const {
          rule,
          unitId,
        } of await this.repository.enabledUnitRules()) {
          const found = this.rules.find(rule);
          if (!found?.unitColumn) {
            continue;
          }
          const job = withTenant({ rule, unitId, day });
          await this.queue.add('batch', job, onceJob(retentionJobId(job)));
          queued++;
        }
        return queued;
      },
      // A deactivated tenant's old records still age out.
      { includeInactive: true },
    );
    let queued = 0;
    for (const count of perTenant.values()) {
      queued += count;
    }
    if (queued > 0) {
      this.logger.log(`Retention queued for ${queued} rule(s)`);
    }
    return queued;
  }

  /** Queues the next batch of a job's rule, in its tenant. */
  queueNext(job: RetentionJob & TenantEnvelope, total: number) {
    const next = { ...job, batch: (job.batch ?? 0) + 1, total };
    return this.queue.add('batch', next, onceJob(retentionJobId(next)));
  }

  /**
   * One batch of `rule` in the current tenant (or one `unitId`), as `system`:
   * the due rows (older than the policy's days, still pending, kept by
   * nothing) purged or anonymised in one transaction with their audit entry. Does
   * nothing for a policy turned off since it was queued.
   */
  async batch(
    system: SystemPrincipal,
    rule: RetentionRule,
    first: boolean,
    unitId?: string,
  ): Promise<RetentionBatch> {
    const policy = unitId
      ? await this.repository.findUnitPolicy(rule.name, unitId)
      : await this.repository.findPolicy(rule.name);
    if (!policy?.enabled) {
      return { count: 0, more: false };
    }
    const scope = unitId
      ? { unitId }
      : rule.unitColumn
        ? { excludeUnitIds: await this.repository.overriddenUnitIds(rule.name) }
        : undefined;
    const cutoff = new Date(Date.now() - policy.days * DAY);
    // Counted before the first batch only: how many due rows stay, and why.
    const { held, referenced }: Omit<RetentionBatch, 'count' | 'more'> = first
      ? await this.repository.countDue(rule, cutoff, scope)
      : {};
    const done = await this.txHost.withTransaction(async () => {
      // Locked, and checked for what keeps them in the same statement.
      const ids = await this.repository.lockDue(
        rule,
        cutoff,
        RETENTION_BATCH,
        scope,
      );
      if (ids.length === 0) {
        return { count: 0, more: false };
      }
      const keys = await this.repository.fileKeys(rule, ids);
      if (rule.action === 'purge') {
        await this.purges.forget(rule.subject, ids);
        await this.repository.deleteRows(rule, ids);
      } else {
        await this.repository.anonymiseRows(rule, ids);
      }
      await this.releaseFiles(rule, keys);
      await this.audit.record(system, {
        action:
          rule.action === 'purge' ? 'retention.purged' : 'retention.anonymised',
        targetType:
          rule.subject.charAt(0).toLowerCase() + rule.subject.slice(1),
        details: {
          rule: rule.name,
          ...(unitId && { unitId }),
          ids,
          retentionDays: policy.days,
        },
      });
      return { count: ids.length, more: ids.length === RETENTION_BATCH };
    });
    if (held || referenced) {
      this.logger.warn('Old records kept', {
        rule: rule.name,
        ...(unitId && { unitId }),
        tenant: requireTenantId(),
        held,
        referenced,
      });
    }
    return { ...done, held, referenced };
  }

  /**
   * The files a batch's rows named that no row names any more, handed to
   * whoever deletes them (modules/storage), in the batch's transaction: a
   * key another row still names (a held one included) stays.
   */
  private async releaseFiles(rule: RetentionRule, keys: string[]) {
    if (keys.length === 0) return;
    const named = await this.repository.namedKeys(rule, keys);
    const released = keys.filter((key) => !named.has(key));
    if (released.length === 0) return;
    const event: RetentionFilesReleasedEvent = {
      rule: rule.name,
      keys: released,
    };
    await this.emitter.emitAsync(RETENTION_EVENTS.filesReleased, event);
  }

  /** Records a finished run on the tenant's or unit's policy. */
  async finish(rule: RetentionRule, total: number, unitId?: string) {
    if (unitId) {
      await this.repository.finishUnit(rule.name, unitId, total);
    } else {
      await this.repository.finish(rule.name, total);
    }
  }
}
