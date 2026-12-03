import { TransactionHost } from '@nestjs-cls/transactional';
import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { Events } from '../../core/outbox/events.js';
import { OutboxRedaction } from '../../core/outbox/outbox-redaction.service.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { Principal } from '../auth/principal.js';
import {
  ExternalPersonalData,
  type ExternalPersonalDataOptions,
  type ExternalPersonalDataSection,
  type ExternalPersonalDataSubject,
  externalSubjectKey,
  PersonalData,
  type PersonalDataOptions,
  type PersonalDataSection,
  type PersonalDataSubject,
  personalDataSubjectErased,
  type PersonalRow,
} from './personal-data.js';
import { PersonalDataRepository } from './personal-data.repository.js';

interface Found {
  options: PersonalDataOptions;
  section: PersonalDataSection;
}

interface FoundExternal {
  options: ExternalPersonalDataOptions;
  section: ExternalPersonalDataSection;
}

/** A batch of the export: the section, the tenant it comes from (null: the account's own), its rows. */
export interface PersonalDataBatch {
  section: string;
  tenantId: string | null;
  rows: PersonalRow[];
}

/**
 * The sections found at start (`@PersonalData()` and `@ExternalPersonalData()`):
 * a person's data export and erasure, plus erasure of non-account subjects
 * (such as external contacts or phone numbers) within a tenant. A name two
 * providers use fails the boot.
 */
@Injectable()
export class PersonalDataService implements OnModuleInit {
  private sections: Found[] = [];
  private externalSections: FoundExternal[] = [];

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly tenancy: Tenancy,
    private readonly repository: PersonalDataRepository,
    @Optional()
    private readonly txHost?: TransactionHost<DatabaseTransactions>,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly events?: Events,
    @Optional() private readonly outboxRedaction?: OutboxRedaction,
  ) {}

  onModuleInit() {
    const names = new Set<string>();
    const seen = new Set<unknown>();
    for (const wrapper of this.discovery.getProviders({
      metadataKey: PersonalData.KEY,
    })) {
      const section = wrapper.instance as PersonalDataSection | undefined;
      const options = this.discovery.getMetadataByDecorator(
        PersonalData,
        wrapper,
      );
      if (!section || !options || seen.has(section)) continue;
      seen.add(section);
      if (names.has(options.name)) {
        throw new Error(
          `Two personal data sections are named "${options.name}": keep one.`,
        );
      }
      names.add(options.name);
      this.sections.push({ options, section });
    }

    const externalNames = new Set<string>();
    const seenExternal = new Set<unknown>();
    for (const wrapper of this.discovery.getProviders({
      metadataKey: ExternalPersonalData.KEY,
    })) {
      const section = wrapper.instance as
        ExternalPersonalDataSection | undefined;
      const options = this.discovery.getMetadataByDecorator(
        ExternalPersonalData,
        wrapper,
      );
      if (!section || !options || seenExternal.has(section)) continue;
      seenExternal.add(section);
      if (externalNames.has(options.name)) {
        throw new Error(
          `Two external personal data sections are named "${options.name}": keep one.`,
        );
      }
      externalNames.add(options.name);
      this.externalSections.push({ options, section });
    }
  }

  /** The tenants a person belongs to, active or not: each holds some of their data. */
  async tenantsOf(userId: string) {
    return this.tenancy.run(null, () => this.repository.tenantIdsOf(userId));
  }

  /**
   * Everything held about the person, batch by batch, to `write`: the
   * account's own sections, then each tenant's. Call it outside a
   * transaction (each scope opens its own context).
   */
  async export(
    userId: string,
    write: (batch: PersonalDataBatch) => Promise<void>,
  ) {
    const scopes: (string | null)[] = [null, ...(await this.tenantsOf(userId))];
    for (const tenantId of scopes) {
      const subject = subjectOf(userId, tenantId);
      await this.tenancy.run(tenantId, async () => {
        for (const { options, section } of this.in(tenantId)) {
          if (!section.rows) continue;
          for await (const rows of batches(section.rows(subject))) {
            if (rows.length > 0) {
              await write({ section: options.name, tenantId, rows });
            }
          }
        }
      });
    }
  }

  /**
   * Every section's erasure in the current scope (`tenantId`: the one the
   * caller runs in, in its transaction). The deletion job calls it once
   * per tenant, then once in no tenant.
   */
  async erase(userId: string, tenantId: string | null) {
    const subject = subjectOf(userId, tenantId);
    for (const { section } of this.in(tenantId)) {
      await section.erase?.(subject);
    }
  }

  /**
   * Erases a non-account subject (e.g. `{ kind: 'phone', value: '+15551234' }`)
   * in the current tenant: runs every matching `@ExternalPersonalData()`
   * section, redacts matching outbox messages and dead letters, records an
   * audit entry with the opaque `subject` key (never the raw value), and
   * publishes `personal-data.subject-erased` — all inside one transaction.
   */
  async eraseSubject(
    actor: Principal,
    input: { kind: string; value: string },
    { ip }: { ip?: string } = {},
  ): Promise<{
    subject: string;
    sections: Record<string, number>;
    outbox: { messages: number; deadLetters: number };
  }> {
    const tenantId = currentTenantScope()?.tenantId;
    if (!tenantId) {
      throw new Error(
        'eraseSubject() must run inside a tenant scope (Tenancy.run()).',
      );
    }
    const key = externalSubjectKey(input.kind, input.value);
    const subject: ExternalPersonalDataSubject = {
      kind: input.kind,
      value: input.value,
      key,
      tenantId,
    };
    const run = async () => {
      const sections: Record<string, number> = {};
      for (const { options, section } of this.externalSections) {
        if (options.kinds && !options.kinds.includes(input.kind)) continue;
        const count = await section.erase(subject);
        sections[options.name] = typeof count === 'number' ? count : 0;
      }
      const outbox = this.outboxRedaction
        ? await this.outboxRedaction.redactSubject(tenantId, key)
        : { messages: 0, deadLetters: 0 };
      await this.audit?.record(actor, {
        action: 'personal-data.subject-erased',
        targetType: 'external_subject',
        targetId: key,
        details: { kind: input.kind, sections, outbox },
        ip,
      });
      await this.events?.publish(
        personalDataSubjectErased,
        { kind: input.kind, subject: key },
        { key },
      );
      return { subject: key, sections, outbox };
    };
    return this.txHost ? this.txHost.withTransaction(run) : run();
  }

  /** The sections asked in this scope, in the order they were found. */
  private in(tenantId: string | null) {
    const scope = tenantId === null ? 'account' : 'tenant';
    return this.sections.filter(({ options }) =>
      options.scopes.includes(scope),
    );
  }
}

const subjectOf = (
  userId: string,
  tenantId: string | null,
): PersonalDataSubject => ({ userId, key: `user:${userId}`, tenantId });

async function* batches(
  rows: Promise<PersonalRow[]> | AsyncIterable<PersonalRow[]>,
): AsyncIterable<PersonalRow[]> {
  if (Symbol.asyncIterator in rows) {
    yield* rows;
  } else {
    yield await rows;
  }
}
