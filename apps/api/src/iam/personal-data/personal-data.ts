import { createHash } from 'node:crypto';
import { DiscoveryService } from '@nestjs/core';
import { defineEvent } from '../../core/outbox/events.js';

/** Whom a section is asked about, and where. */
export interface PersonalDataSubject {
  userId: string;
  /** `user:<id>`: how the person appears as an owner, an actor, a recipient. */
  key: string;
  /** The tenant this call runs in (its queries are bound to it); null: the account's own, in no tenant. */
  tenantId: string | null;
}

/** One record of a section, as the export writes it. */
export type PersonalRow = Record<string, unknown>;

/**
 * What a module holds about a person, for their data export and their
 * account's deletion: mark one provider `@PersonalData({ name, scopes })`
 * (README.md). Every method runs in the scope it is asked for, in a
 * transaction of its own for `erase`: the module's queries just run.
 */
export interface PersonalDataSection {
  /** The person's rows in this scope: one batch, or batches. */
  rows?(
    subject: PersonalDataSubject,
  ): Promise<PersonalRow[]> | AsyncIterable<PersonalRow[]>;
  /**
   * At the deletion: remove or anonymise what identifies the person in
   * this scope. Business records usually stay, without the name.
   */
  erase?(subject: PersonalDataSubject): Promise<void>;
}

export interface PersonalDataOptions {
  /** The section's name in the export (`favorites`); unique. */
  name: string;
  /**
   * Where its rows live: `tenant` (asked once per tenant the person
   * belongs to, in that tenant), `account` (once, in no tenant: global
   * tables and rows of no tenant), or both.
   */
  scopes: readonly ('tenant' | 'account')[];
}

/** Marks a provider that implements PersonalDataSection. */
export const PersonalData =
  DiscoveryService.createDecorator<PersonalDataOptions>();

/**
 * A data subject that is not an account of this app (e.g. an external
 * contact, a customer email, a phone number), scoped to one tenant.
 */
export interface ExternalPersonalDataSubject {
  /** What identifies the subject (`phone`, `email`, `contact`, …). */
  kind: string;
  /** The identifier value (normalised by the caller). */
  value: string;
  /**
   * Non-reversible opaque key (`externalSubjectKey(kind, value)`), safe to
   * store in audit logs and outbox `headers.subject` without persisting PII.
   */
  key: string;
  tenantId: string;
}

/**
 * What a module holds about a non-account subject (e.g. a phone number or
 * external customer): mark one provider `@ExternalPersonalData({ name, kinds? })`.
 * Runs inside the caller's tenant transaction.
 */
export interface ExternalPersonalDataSection {
  /** Optional export rows for this external subject. */
  rows?(
    subject: ExternalPersonalDataSubject,
  ): Promise<PersonalRow[]> | AsyncIterable<PersonalRow[]>;
  /** Remove or anonymise identifying data for `subject`; optionally returns the row count touched. */
  erase(subject: ExternalPersonalDataSubject): Promise<number | void>;
}

export interface ExternalPersonalDataOptions {
  /** Unique section name (`calls`, `contacts`, …). */
  name: string;
  /** Which subject kinds this section handles; omit to receive every kind. */
  kinds?: readonly string[];
}

/** Marks a provider that implements `ExternalPersonalDataSection`. */
export const ExternalPersonalData =
  DiscoveryService.createDecorator<ExternalPersonalDataOptions>();

/**
 * Deterministic, non-reversible key for a non-account subject: safe to record
 * in audit details and in `Events.publish(..., { subject })` so erasure can
 * scrub queued/dead-lettered events without storing raw PII.
 */
export function externalSubjectKey(kind: string, value: string): string {
  const digest = createHash('sha256')
    .update(`${kind}\0${value}`)
    .digest('hex')
    .slice(0, 32);
  return `${kind}:${digest}`;
}

/** Published in the erasure transaction for async cleanup (files, background stores). */
export const personalDataSubjectErased = defineEvent<{
  kind: string;
  subject: string;
}>('personal-data.subject-erased');
