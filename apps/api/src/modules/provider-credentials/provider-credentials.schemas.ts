import { z } from 'zod';
import { listSchema } from '../../core/http/pagination.js';

const kind = z
  .string()
  .meta({ example: 'sms', description: 'What it is for.' });
const provider = z.string().meta({ example: 'twilio' });
const name = z.string().trim().min(1).max(100).meta({ example: 'Main Twilio' });
const fields = z.record(z.string().max(100), z.string().max(10_000));

/** A provider a module declared, with what its form asks. */
const credentialProviderSchema = z
  .object({
    kind,
    kindLabel: z.string().meta({ example: 'Text messages (SMS)' }),
    key: provider,
    label: z.string().meta({ example: 'Twilio' }),
    checked: z
      .boolean()
      .describe(
        'Whether the provider is asked before the credential is saved, and can be asked again.',
      ),
    fields: z.array(
      z.object({
        name: z.string(),
        title: z.string(),
        description: z.string().nullable(),
        required: z.boolean(),
        secret: z.boolean().describe('Never answered once saved.'),
        options: z
          .array(z.string())
          .nullable()
          .describe('The values it may take; null: any text.'),
      }),
    ),
  })
  .meta({ id: 'CredentialProvider' });

export const credentialProviderListSchema = listSchema(credentialProviderSchema)
  .extend({
    platform: z
      .boolean()
      .describe(
        "This is the operators' tenant: its credentials serve every tenant that has none of its own, and the platform's account mail.",
      ),
  })
  .meta({ id: 'CredentialProviderList' });

export const providerCredentialSchema = z
  .object({
    id: z.uuid(),
    kind,
    provider,
    name: z.string(),
    fields: z
      .record(z.string(), z.string())
      .describe('Its fields that are not secret.'),
    hints: z
      .record(z.string(), z.string())
      .describe(
        'The last four characters of each secret, when it is long enough to show them.',
      ),
    isDefault: z
      .boolean()
      .describe('Used in the tenant where nothing chose another.'),
    unitIds: z
      .array(z.uuid())
      .describe('The organizational units that use it instead of the default.'),
    lastUsedAt: z.iso.datetime().nullable().describe('To the minute.'),
    lastError: z
      .string()
      .nullable()
      .describe('Why its last use or test failed; null once one works.'),
    lastErrorAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'ProviderCredential' });
export type ProviderCredentialView = z.infer<typeof providerCredentialSchema>;

export const providerCredentialListSchema = listSchema(
  providerCredentialSchema,
).meta({ id: 'ProviderCredentialList' });

/** Body of `POST /provider-credentials`. */
export const createProviderCredentialSchema = z.object({
  kind,
  provider,
  name,
  fields: fields.describe('Every field of the provider, the secret ones too.'),
});
export type CreateProviderCredential = z.infer<
  typeof createProviderCredentialSchema
>;

/** Body of `PATCH /provider-credentials/{id}`. */
export const updateProviderCredentialSchema = z
  .object({
    name: name.optional(),
    fields: fields
      .optional()
      .describe(
        'Replaces them all: the secrets are asked again, so a changed server never gets an old password.',
      ),
  })
  .refine((body) => body.name !== undefined || body.fields !== undefined, {
    message: 'Nothing to change.',
  });
export type UpdateProviderCredential = z.infer<
  typeof updateProviderCredentialSchema
>;

/** Body of `PUT /provider-credentials/defaults/{kind}`. */
export const setCredentialDefaultSchema = z.object({
  credentialId: z
    .uuid()
    .nullable()
    .describe('Null: none of its own; the next in line is used.'),
  unitId: z
    .uuid()
    .nullish()
    .describe('For one organizational unit; left out: the whole tenant.'),
});
export type SetCredentialDefault = z.infer<typeof setCredentialDefaultSchema>;
