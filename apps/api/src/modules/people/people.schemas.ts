import { z } from 'zod';
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  pageSchema,
} from '../../core/http/pagination.js';
import { UNIT_TYPES } from '../../iam/organization/organization.tables.js';

/** Rows GET /v1/people answers at most, and the keys `key=` resolves at most. */
export const MAX_PEOPLE = 20;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** A principal key a member may resolve to a name: `user:<uuid>` or `client:<uuid>`. */
const PERSON_KEY = new RegExp(`^(user|client):${UUID}$`);

/** `a,b,c`: the items, trimmed, without empty ones. */
const commaList = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);

/** The query of GET /v1/people. */
export const peopleQuerySchema = z
  .object({
    q: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Part of the name, any case (`%` and `_` are themselves). Absent: the first by name. Not with `key`.',
      )
      .meta({ example: 'maya' }),
    key: commaList
      .pipe(
        z
          .array(
            z
              .string()
              .regex(PERSON_KEY, 'A key is `user:<uuid>` or `client:<uuid>`'),
          )
          .min(1)
          .max(MAX_PEOPLE),
      )
      .optional()
      .describe(
        `Principal keys to name instead of a search, comma-separated, ${MAX_PEOPLE} at most: \`user:<id>\` (a member, or a former member: they still own records) or \`client:<id>\` (an API client of your tenant). A key with no name in your tenant is left out of the answer. Not with \`q\`; \`limit\` doesn't apply.`,
      ),
    limit: z.coerce.number().int().min(1).max(MAX_PEOPLE).default(10),
    lang: z.string().max(35).optional(),
  })
  .strict()
  .superRefine((query, ctx) => {
    if (query.q !== undefined && query.key !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['key'],
        message: '`q` searches, `key` names: send one of them',
        input: query.key,
      });
    }
  });
export type PeopleQuery = z.infer<typeof peopleQuerySchema>;

/** A member of the tenant, as every member sees them: a key and a name. */
export const personSchema = z.object({
  key: z
    .string()
    .describe(
      'The principal key, `user:<id>` (`client:<id>` only when asked for by `key`): mention a user with `@user:<id>`; the key records hold for their author or owner.',
    )
    .meta({ example: 'user:0198c2a4-6f1e-7c3a-9d2b-5e8f1a2b3c4d' }),
  name: z.string().meta({ example: 'Maya Patel' }),
  avatarUrl: z
    .string()
    .nullable()
    .describe('Their picture (`GET /v1/people/{id}/avatar`), null for none.'),
});

/** The query of GET /v1/organizational-units. */
export const unitsQuerySchema = z
  .object({
    q: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Part of the unit name, any case (`%` and `_` are themselves).')
      .meta({ example: 'sales' }),
    id: commaList
      .pipe(z.array(z.uuid()).min(1).max(MAX_LIMIT))
      .optional()
      .describe(
        `Unit ids to name, comma-separated, ${MAX_LIMIT} at most: an id your tenant has no unit of is left out of the answer.`,
      ),
    creates: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Only the units where you may create a record of this kind (as permissions name it): what the `unitId` of a new one may hold. None when you may create none.',
      )
      .meta({ example: 'Note' }),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .default(DEFAULT_LIMIT)
      .describe(
        `Units a page holds: ${DEFAULT_LIMIT} without it, ${MAX_LIMIT} at most (more is a 400).`,
      ),
    cursor: z
      .uuid()
      .optional()
      .describe(
        '`nextCursor` of the previous page (the same `q`, `id` and `creates`).',
      ),
    lang: z.string().max(35).optional(),
  })
  .strict();
export type UnitsQuery = z.infer<typeof unitsQuerySchema>;

/** A unit of the tenant, as every member sees it: its name and its place in the tree. */
export const unitRefSchema = z.object({
  id: z.uuid().describe("What a record's `unitId` holds."),
  type: z.enum(UNIT_TYPES),
  name: z.string().meta({ example: 'North' }),
  parentId: z
    .uuid()
    .nullable()
    .describe('The unit it is under; null for a top-level unit.'),
  depth: z.number().int().describe('0 for a top-level unit.'),
});

/** A page of GET /v1/organizational-units. */
export const unitsPageSchema = pageSchema(unitRefSchema)
  .pick({ items: true, nextCursor: true })
  .extend({
    limited: z
      .boolean()
      .optional()
      .describe(
        'Only with `creates`. True: you may create one in these units only. False: anywhere, in no unit too.',
      ),
  });
