import { z } from 'zod';
import { SCIM_SCHEMA } from './scim-error.filter.js';

// For the OpenAPI document only (`schema`, not `standardSchema`): nothing shapes or checks an answer with these.

const schemas = z.array(z.string());

const meta = z.object({
  resourceType: z.string(),
  created: z.iso.datetime(),
  lastModified: z.iso.datetime(),
  location: z.url(),
});

/** Loose: the attributes the identity provider sent are answered back. */
export const userResource = z.looseObject({
  schemas,
  id: z.uuid(),
  externalId: z.string().optional(),
  userName: z.string(),
  active: z.boolean(),
  meta,
});

export const groupResource = z.object({
  schemas,
  id: z.uuid(),
  externalId: z.string().optional(),
  displayName: z.string(),
  members: z
    .array(z.object({ value: z.uuid(), display: z.string(), $ref: z.url() }))
    .optional(),
  meta,
});

export const listResponse = <T extends z.ZodType>(resource: T) =>
  z.object({
    schemas,
    totalResults: z.int(),
    startIndex: z.int(),
    itemsPerPage: z.int(),
    Resources: z.array(resource),
  });

const supported = z.object({ supported: z.boolean() });

export const serviceProviderConfig = z.object({
  schemas,
  patch: supported,
  bulk: supported.extend({
    maxOperations: z.int(),
    maxPayloadSize: z.int(),
  }),
  filter: supported.extend({ maxResults: z.int() }),
  changePassword: supported,
  sort: supported,
  etag: supported,
  authenticationSchemes: z.array(
    z.object({
      type: z.string(),
      name: z.string(),
      description: z.string(),
      primary: z.boolean(),
    }),
  ),
});

export const resourceType = z.object({
  schemas: z.array(z.literal(SCIM_SCHEMA.resourceType)),
  id: z.string(),
  name: z.string(),
  endpoint: z.string(),
  schema: z.string(),
  schemaExtensions: z
    .array(z.object({ schema: z.string(), required: z.boolean() }))
    .optional(),
});

/** `@ApiOkResponse(answer(…))`: the schema as the document writes it. */
export const answer = (schema: z.ZodType) => {
  const { $schema: _, ...json } = z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'output',
  }) as Record<string, unknown>;
  return { schema: json };
};
