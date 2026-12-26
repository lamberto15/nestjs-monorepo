import { z } from 'zod';
import { publishSchemas } from '../../core/http/openapi.js';

/** At most this many duplicates are listed: the likeliest are the newest. */
export const MAX_DUPLICATES = 20;

const shownRecordSchema = z
  .record(z.string(), z.unknown())
  .describe('The record as you may read it (fields hidden from you left out).');

/** A likely duplicate: the record, and the rules it matched. */
const duplicateSchema = z
  .object({
    id: z.uuid(),
    matched: z
      .array(z.array(z.string()))
      .describe(
        'The rules it matched, each the fields whose values are the same (text without case or surrounding spaces).',
      )
      .meta({ example: [['title']] }),
    record: shownRecordSchema,
  })
  .meta({ id: 'Duplicate' });

export const duplicateListSchema = z
  .object({ items: z.array(duplicateSchema) })
  .meta({ id: 'DuplicateList' });

/** POST /<path>/duplicates: values a record would have, before it is created or changed. */
export const findDuplicatesSchema = z.object({
  values: z
    .record(
      z.string(),
      z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]),
    )
    .describe("The record's values by field (a create or PATCH body's)."),
  excludeId: z
    .uuid()
    .optional()
    .describe('The record being changed: never its own duplicate.'),
});
export type FindDuplicatesDto = z.infer<typeof findDuplicatesSchema>;

/** POST …/{id}/merge and …/merge/preview: the duplicate, and which values survive. */
export const mergeSchema = z.object({
  duplicateId: z
    .uuid()
    .describe(
      'The record merged into this one: it goes to the recycle bin once merged.',
    ),
  fields: z
    .record(z.string(), z.enum(['survivor', 'duplicate']))
    .default({})
    .describe(
      "Whose value each field keeps, by its name in the preview (a custom field's is `custom.<key>`): `duplicate` takes the duplicate's; any field left out keeps the survivor's.",
    )
    .meta({ example: { title: 'duplicate' } }),
});
export type MergeDto = z.infer<typeof mergeSchema>;

/** What a merge would do, as the caller may see it. */
export const mergePreviewSchema = z
  .object({
    survivor: shownRecordSchema,
    duplicate: shownRecordSchema,
    fields: z
      .array(
        z.object({
          name: z.string(),
          label: z
            .string()
            .optional()
            .describe(
              "The name people gave a value an add-on keeps (a custom field's label). The record's own fields have none.",
            ),
          survivor: z.unknown(),
          duplicate: z.unknown(),
          differs: z.boolean(),
          keep: z.enum(['survivor', 'duplicate']),
        }),
      )
      .describe(
        'The fields you may read on both and change on the survivor: the ones you may choose. Custom fields too, as `custom.<key>`.',
      ),
    result: shownRecordSchema.describe('The survivor once merged.'),
    moves: z
      .object({
        references: z.array(
          z.object({ subject: z.string(), field: z.string(), count: z.int() }),
        ),
      })
      .describe(
        'The records whose references point at the duplicate and move to the survivor. What other add-ons keep (tags, comments…) moves too, in the same transaction.',
      ),
  })
  .meta({ id: 'MergePreview' });
export type MergePreview = z.infer<typeof mergePreviewSchema>;

// The record panels type their answers from these, with or without a feature.
publishSchemas('merge', duplicateListSchema, mergePreviewSchema);

/** The survivor of a merge, as its GET shows it. */
export const mergedRecordSchema = z.record(z.string(), z.unknown());
