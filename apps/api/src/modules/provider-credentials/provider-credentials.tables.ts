import {
  index,
  jsonb,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { at, timestamps, uuidPk } from '../../core/database/columns.js';
import { secretColumns } from '../../core/database/secret-columns.js';
import {
  encrypted,
  encryptedText,
} from '../../core/encryption/encrypted-columns.js';
import {
  tenantReference,
  tenantTable,
} from '../../core/tenancy/tenant-tables.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';

/**
 * The named credentials of outside providers a tenant keeps ("Main Twilio").
 * The operators' tenant's are the platform's. A record that chooses one
 * points here with `tenantReference(…, 'no action')`.
 */
export const providerCredentials = tenantTable(
  'provider_credentials',
  {
    id: uuidPk(),
    /** What it is for: `sms`, `mail`. */
    kind: text('kind').notNull(),
    /** Whose it is: `twilio`. */
    provider: text('provider').notNull(),
    name: text('name').notNull(),
    /** The fields that are not secret: an account's id, a sender's address. */
    fields: jsonb('fields').$type<Record<string, string>>().notNull(),
    /** The secret ones, as JSON with the row's id (sealed-fields.ts). */
    sealedFields: encryptedText('sealed_fields').notNull(),
    /** The last characters of each secret, to tell two apart. */
    hints: jsonb('hints').$type<Record<string, string>>().notNull(),
    /** To the minute: a busy credential is not written at each use. */
    lastUsedAt: at('last_used_at'),
    /** What the provider said at the last use, when it failed; emptied by one that works. */
    lastError: text('last_error'),
    lastErrorAt: at('last_error_at'),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex('provider_credentials_name_idx').on(t.tenantId, t.kind, t.name),
  ],
  { referenced: true },
);
encrypted(providerCredentials.sealedFields);
secretColumns(providerCredentials, [
  providerCredentials.sealedFields,
  providerCredentials.hints,
]);

/** Which credential a kind goes through where nothing chose one: the tenant's (no unit), or a unit's own. */
export const providerCredentialDefaults = tenantTable(
  'provider_credential_defaults',
  {
    id: uuidPk(),
    kind: text('kind').notNull(),
    /** Null: the whole tenant's. */
    unitId: uuid('unit_id'),
    credentialId: uuid('credential_id').notNull(),
    ...timestamps(),
  },
  (t) => [
    unique('provider_credential_defaults_scope_key')
      .on(t.tenantId, t.kind, t.unitId)
      .nullsNotDistinct(),
    index('provider_credential_defaults_credential_idx').on(
      t.tenantId,
      t.credentialId,
    ),
    index('provider_credential_defaults_unit_idx').on(t.tenantId, t.unitId),
    tenantReference(
      'provider_credential_defaults_unit_fk',
      [t.tenantId, t.unitId],
      [organizationalUnits.tenantId, organizationalUnits.id],
      'cascade',
    ),
    // One in use is not deleted; checked at the statement's end, so a tenant still goes whole.
    tenantReference(
      'provider_credential_defaults_credential_fk',
      [t.tenantId, t.credentialId],
      [providerCredentials.tenantId, providerCredentials.id],
      'no action',
    ),
  ],
);
