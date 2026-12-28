import { DiscoveryService } from '@nestjs/core';
import type { z } from 'zod';
import type { Normalizer } from '../../core/encryption/data-cipher.js';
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
   * this scope. Business records usually stay, without the name. It runs
   * again once a legal hold that kept some of it (`notHeld()` in its SQL,
   * iam/holds) is released: by then the account has no address.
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
   * Its opaque key (`PersonalDataService.subjectKey()`), safe to store in
   * the audit log and in an outbox message's headers.
   */
  key: string;
  tenantId: string;
}

/** How a subject's erasure was asked for. */
export interface ExternalErasureRequest {
  /** The value as it was given: finds the rows stored in that form. */
  raw: string;
  /** The section's own `options`, as their schemas read them. */
  options: Record<string, unknown>;
}

/**
 * What a module holds about a non-account subject (e.g. a phone number or
 * external customer): mark one provider `@ExternalPersonalData({ name, kinds? })`.
 * Runs inside the caller's tenant transaction.
 */
export interface ExternalPersonalDataSection {
  /** Remove or anonymise identifying data for `subject`; optionally returns the row count touched. */
  erase(
    subject: ExternalPersonalDataSubject,
    request: ExternalErasureRequest,
  ): Promise<number | void>;
}

export interface ExternalPersonalDataOptions {
  /** Unique section name (`calls`, `contacts`, …). */
  name: string;
  /**
   * Which subject kinds this section handles; omit to receive every kind.
   * With each kind's normalizer (`{ phone: normalizers.phone }`,
   * core/encryption/data-cipher.ts) the route erases it too; a list leaves
   * it to `eraseSubject()`, whose caller normalises.
   */
  kinds?: readonly string[] | Readonly<Record<string, Normalizer>>;
  /**
   * The options its erasure takes, by name with their schemas
   * (`{ removeOptOut: z.boolean().default(false) }`). One no section of the
   * kind declares is refused.
   */
  options?: z.ZodRawShape;
}

/** Marks a provider that implements `ExternalPersonalDataSection`. */
export const ExternalPersonalData =
  DiscoveryService.createDecorator<ExternalPersonalDataOptions>();

/** Published in the erasure transaction for async cleanup (files, background stores). */
export const personalDataSubjectErased = defineEvent<{
  kind: string;
  subject: string;
}>('personal-data.subject-erased');
