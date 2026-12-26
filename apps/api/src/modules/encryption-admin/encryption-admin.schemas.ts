import { z } from 'zod';

export const encryptionStatusSchema = z
  .object({
    enabled: z
      .boolean()
      .describe('False while DATA_ENCRYPTION_KEYS is not set.'),
    dataKeyId: z
      .string()
      .nullable()
      .describe('The key new values are encrypted with.'),
    indexKeyId: z
      .string()
      .nullable()
      .describe('The key new blind indexes are made with.'),
    upToDate: z
      .boolean()
      .describe(
        'Every row is under the first key of the list: the others may leave the environment.',
      ),
    columns: z
      .array(
        z.object({
          column: z.string().meta({ example: 'webhook_senders.secret' }),
          blindIndex: z.boolean(),
          staleRows: z
            .int()
            .describe(
              'Rows, in every tenant, whose value or index is not under the current key.',
            ),
          clearRows: z
            .int()
            .describe(
              'Rows in the clear, from before there were keys: they need none, and the next re-encryption seals them.',
            ),
          waitsFor: z
            .string()
            .nullable()
            .describe(
              'Where the re-encryption cannot rewrite the stale rows: what they wait for to go. Null where it can.',
            ),
        }),
      )
      .describe(
        'Everywhere values are kept under DATA_ENCRYPTION_KEYS: the encrypted columns, and what packages store (`nest_webhooks.endpoints.secrets`, `nest_workflows`).',
      ),
  })
  .meta({ id: 'EncryptionStatus' });

export const reencryptionQueuedSchema = z
  .object({
    queued: z
      .int()
      .describe(
        'Jobs queued: one per tenant (or for what belongs to none) with rows to rewrite.',
      ),
  })
  .meta({ id: 'ReencryptionQueued' });
