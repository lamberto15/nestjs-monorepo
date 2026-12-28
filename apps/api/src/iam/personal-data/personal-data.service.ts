import { createHmac, randomBytes } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  Injectable,
  type OnModuleInit,
} from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { t } from '@nestjs/i18n';
import { z } from 'zod';
import type { DatabaseTransactions } from '../../core/database/database.js';
import type { Normalizer } from '../../core/encryption/data-cipher.js';
import { validationException } from '../../core/http/problem-details.filter.js';
import { Events } from '../../core/outbox/events.js';
import { OutboxRedaction } from '../../core/outbox/outbox-redaction.service.js';
import { Secrets } from '../../core/secrets/secrets.service.js';
import { currentTenantScope } from '../../core/tenancy/tenant-scope.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { Principal } from '../auth/principal.js';
import { LegalHoldsService } from '../holds/holds.service.js';
import {
  ExternalPersonalData,
  type ExternalPersonalDataOptions,
  type ExternalPersonalDataSection,
  type ExternalPersonalDataSubject,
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

const SUBJECT_KEY_SECRET = 'personal-data-subject-key';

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
  /** The kinds the route erases, each with its one normalizer. */
  private readonly normalizers = new Map<string, Normalizer>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly tenancy: Tenancy,
    private readonly repository: PersonalDataRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly audit: AuditService,
    private readonly events: Events,
    private readonly outboxRedaction: OutboxRedaction,
    private readonly secrets: Secrets,
    private readonly holds: LegalHoldsService,
  ) {}

  /** The HMAC key of subjectKey(), its own secret in core/secrets. */
  private subjectSecret!: Buffer;

  /**
   * The opaque key of a non-account subject (`phone`, `+15551234`): an HMAC
   * under a secret of this server, so a key in the audit log or an outbox
   * header can't be reversed by trying every phone number. Publishers tag
   * events with it (`Events.publish(…, { subject })`) and eraseSubject()
   * finds them by it: both must pass the value normalised the same way.
   */
  subjectKey(kind: string, value: string) {
    const digest = createHmac('sha256', this.subjectSecret)
      .update(`${kind}\0${value}`)
      .digest('hex')
      .slice(0, 32);
    return `${kind}:${digest}`;
  }

  async onModuleInit() {
    this.subjectSecret = Buffer.from(
      await this.secrets.loadOrCreate(SUBJECT_KEY_SECRET, () =>
        randomBytes(32).toString('base64url'),
      ),
      'base64url',
    );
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
      this.addNormalizers(options);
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
   * per tenant, then once in no tenant. What a legal hold of the tenant
   * keeps meanwhile is left to eraseReleased().
   */
  async erase(userId: string, tenantId: string | null) {
    const subject = subjectOf(userId, tenantId);
    if (tenantId) await this.holds.noteErased(userId);
    for (const { section } of this.in(tenantId)) {
      await section.erase?.(subject);
    }
    // Again, for a hold placed while the sections ran.
    if (tenantId) await this.holds.noteErased(userId);
  }

  /**
   * What the current tenant's legal holds, released since, had kept of
   * people whose account is deleted: their erasure again, a transaction
   * each. What another hold still keeps waits for that one. A failure stops
   * no other person's, and the next night tries again.
   */
  async eraseReleased(tenantId: string) {
    const released = await this.holds.toEraseAgain();
    const failures: unknown[] = [];
    for (const userId of new Set(released.flatMap((hold) => hold.userIds))) {
      await this.txHost
        .withTransaction(() => this.erase(userId, tenantId))
        .catch((error: unknown) => failures.push(error));
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `${failures.length} deleted account(s) not erased after a legal hold`,
      );
    }
    if (released.length > 0) {
      await this.holds.erasedAgain(released.map((hold) => hold.id));
    }
  }

  /** Two normalizers of one kind would be two keys for one person: refused at start. */
  private addNormalizers({ name, kinds = [] }: ExternalPersonalDataOptions) {
    if (isList(kinds)) return;
    for (const [kind, normalize] of Object.entries(kinds)) {
      if ((this.normalizers.get(kind) ?? normalize) !== normalize) {
        throw new Error(
          `The external personal data section "${name}" normalises "${kind}" with another function than an earlier one: share it.`,
        );
      }
      this.normalizers.set(kind, normalize);
    }
  }

  /**
   * eraseSubject() for a value as someone typed it (the route's): of a kind
   * a section declares with its normalizer, else a 400
   * `unknown_subject_kind`. A kind without one is refused rather than
   * searched as given: it would answer that all is erased, having found
   * nothing.
   */
  async eraseAsGiven(
    actor: Principal,
    input: { kind: string; value: string; options?: Record<string, unknown> },
    meta?: { ip?: string },
  ) {
    const normalize = this.normalizers.get(input.kind);
    if (!normalize) {
      throw new BadRequestException({
        code: 'unknown_subject_kind',
        message: t('personalData.unknownSubjectKind', {
          args: { kinds: [...this.normalizers.keys()].join(', ') || '-' },
        }),
      });
    }
    let value = '';
    try {
      value = normalize(input.value);
    } catch {
      // Refused below, without its message: it may quote the value.
    }
    // An empty value would match every row that has none.
    if (!value) {
      throw validationException([
        { path: ['value'], message: t('personalData.invalidSubjectValue') },
      ]);
    }
    return this.eraseSubject(
      actor,
      { ...input, value, raw: input.value },
      meta,
    );
  }

  /**
   * Erases a non-account subject (e.g. `{ kind: 'phone', value: '+15551234' }`)
   * in the current tenant: runs every matching `@ExternalPersonalData()`
   * section, deletes the outbox messages and dead letters tagged with it, records an
   * audit entry with the opaque `subject` key and the options' names (never
   * the value, in either form), and publishes `personal-data.subject-erased`
   * — all inside one transaction. `value` is normalised by the caller,
   * `raw` what it was before; an option no section of the kind takes is a
   * 400, before anything is erased.
   */
  async eraseSubject(
    actor: Principal,
    input: {
      kind: string;
      value: string;
      raw?: string;
      options?: Record<string, unknown>;
    },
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
    const key = this.subjectKey(input.kind, input.value);
    const subject: ExternalPersonalDataSubject = {
      kind: input.kind,
      value: input.value,
      key,
      tenantId,
    };
    const { raw = input.value, options: given = {} } = input;
    const matching = this.externalSections.filter(({ options }) =>
      handles(options, input.kind),
    );
    const taken = readOptions(matching, given);
    return this.txHost.withTransaction(async () => {
      const sections: Record<string, number> = {};
      for (const [i, { options, section }] of matching.entries()) {
        const request = { raw, options: taken[i]! };
        const count = await section.erase(subject, request);
        sections[options.name] = typeof count === 'number' ? count : 0;
      }
      const outbox = await this.outboxRedaction.deleteSubject(tenantId, key);
      await this.audit.record(actor, {
        action: 'personal-data.subject-erased',
        targetType: 'external_subject',
        targetId: key,
        details: {
          kind: input.kind,
          options: Object.keys(given),
          sections,
          outbox,
        },
        ip,
      });
      await this.events.publish(
        personalDataSubjectErased,
        { kind: input.kind, subject: key },
        { key },
      );
      return { subject: key, sections, outbox };
    });
  }

  /** The sections asked in this scope, in the order they were found. */
  private in(tenantId: string | null) {
    const scope = tenantId === null ? 'account' : 'tenant';
    return this.sections.filter(({ options }) =>
      options.scopes.includes(scope),
    );
  }
}

const isList = (
  kinds: NonNullable<ExternalPersonalDataOptions['kinds']>,
): kinds is readonly string[] => Array.isArray(kinds);

const handles = ({ kinds }: ExternalPersonalDataOptions, kind: string) =>
  !kinds || (isList(kinds) ? kinds : Object.keys(kinds)).includes(kind);

/**
 * Each section's own of the `given` options, in the sections' order. A 400
 * for one none of them declares (a typo would leave something behind,
 * silently) and for a value its schema refuses.
 */
function readOptions(
  sections: FoundExternal[],
  given: Record<string, unknown>,
): Record<string, unknown>[] {
  const shapes = sections.map(({ options }) => options.options ?? {});
  const known = new Set(shapes.flatMap(Object.keys));
  const issues: { path: PropertyKey[]; message: string }[] = Object.keys(given)
    .filter((name) => !known.has(name))
    .map((name) => ({
      path: [name],
      message: t('personalData.unknownErasureOption'),
    }));
  const read = shapes.map((shape) => {
    const { data, error } = z.object(shape).safeParse(given);
    issues.push(...(error?.issues ?? []));
    return data ?? {};
  });
  if (issues.length > 0) {
    throw validationException(
      issues.map(({ path, message }) => ({
        path: ['options', ...path],
        message,
      })),
    );
  }
  return read;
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
