import { z } from 'zod';
import { flagRuleSchema, MAX_RULES } from './settings.rules.js';
import { SETTING_VALUE_TYPES } from './settings.value-schema.js';
import { SETTING_SCOPES } from './settings.types.js';

/** A declared key: `notes.publishDelay`. */
export const settingKey = z
  .string()
  .regex(
    /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/,
    'a dotted key: feature.name',
  )
  .max(100)
  .meta({ example: 'notes.publishDelay' });

/** Targeting rules of a flag (setting-rules.ts): first match wins, before the plain value. */
const rulesField = z
  .array(flagRuleSchema)
  .max(MAX_RULES)
  .describe(
    'Flags: targeting rules, in order; the first whose conditions all hold decides (on, off or a rollout inside the group), before the value and the rollout. Conditions (`key` + `params`): principalKind {kinds}, role {roleIds} (tenant scope), emailDomain {domains} (verified emails), locale {locales}, tenantSlug {slugs}, tenantOperator {operator}. A condition that cannot be evaluated does not hold.',
  );

/** A setting as a caller sees it: its effective value for them, and where it came from. */
export const settingViewSchema = z.object({
  key: settingKey,
  label: z.string(),
  description: z.string().nullable(),
  flag: z
    .boolean()
    .describe(
      'A feature flag (boolean, may roll out to a share of principals).',
    ),
  secret: z
    .boolean()
    .describe(
      'Kept encrypted and never shown: `value` is null, `source` says whether one is set.',
    ),
  scopes: z
    .array(z.enum(SETTING_SCOPES))
    .describe('Where it may be set; `user`: you may set it for yourself.'),
  public: z.boolean(),
  value: z.unknown(),
  source: z
    .enum([...SETTING_SCOPES, 'rule', 'rollout', 'platform', 'default'])
    .describe('Where your value comes from.'),
  default: z.unknown(),
  type: z
    .enum(SETTING_VALUE_TYPES)
    .describe(
      "The value's kind, from the declaration's schema: the input to show. `json`: anything else (an object, a union); `schema` says what.",
    ),
  options: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .describe('`enum`: the values it takes.'),
  min: z.number().optional().describe('`number`: the smallest it takes.'),
  max: z.number().optional().describe('`number`: the largest it takes.'),
  integer: z.boolean().optional().describe('`number`: whole numbers only.'),
  maxLength: z
    .int()
    .optional()
    .describe('`string`: the most characters it takes.'),
  schema: z
    .record(z.string(), z.unknown())
    .describe(
      "The value's JSON Schema (draft 2020-12), generated from the declaration: patterns, exclusive bounds, an object's shape. What it can't express (a refinement) is still checked on PUT.",
    ),
  canEdit: z
    .boolean()
    .describe(
      'You may set and remove its value for the tenant, a unit or a principal (PUT and DELETE /v1/settings/{key}, every scope it takes): Setting.update, or the permission the setting declares instead; not while impersonating.',
    ),
  canSetMine: z
    .boolean()
    .describe(
      'You may set your own value (PUT and DELETE /v1/settings/{key}/mine): its scopes include `user`, and you hold its permission if it declares one.',
    ),
  platform: z
    .object({
      value: z.unknown().describe('Null: only `rollout` applies.'),
      enforced: z
        .boolean()
        .describe(
          "Beats every tenant's, unit's and principal's value (a kill switch).",
        ),
      rollout: z
        .int()
        .min(0)
        .max(100)
        .nullable()
        .describe(
          "Flags: the percentage of each tenant's principals it is on for, when no value is set.",
        ),
      rules: rulesField,
    })
    .nullable()
    .describe(
      "What the deployment's operators set for every tenant: below each tenant's own values, or above them all when enforced. Null: nothing set.",
    ),
  canEditPlatform: z
    .boolean()
    .describe(
      'You may set and remove the platform value (PUT and DELETE /v1/settings/{key}/platform): Setting.update in the operator tenant.',
    ),
});

/** A stored override, for those who manage settings. */
export const settingOverrideSchema = z.object({
  key: settingKey,
  scope: z.enum(SETTING_SCOPES),
  scopeId: z
    .string()
    .describe(
      "The unit's id, the principal's key (`user:<id>`), or '' for the tenant.",
    ),
  value: z.unknown(),
  rollout: z.int().min(0).max(100).nullable(),
  rules: rulesField,
  updatedBy: z.string(),
  updatedAt: z.iso.datetime(),
});

export const setSettingSchema = z
  .object({
    scope: z.enum(SETTING_SCOPES).default('tenant'),
    scopeId: z
      .string()
      .max(100)
      .optional()
      .describe(
        "For unit: the organizational unit's id; for user: the principal's key (`user:<id>`, `client:<id>`).",
      ),
    value: z
      .unknown()
      .optional()
      .describe(
        "The value; left out with `rollout`: the flag's rollout alone applies.",
      ),
    rollout: z
      .int()
      .min(0)
      .max(100)
      .nullable()
      .optional()
      .describe(
        "Flags, tenant scope: the percentage of the tenant's principals the flag is on for.",
      ),
    rules: rulesField
      .optional()
      .describe(
        'Flags, tenant scope: targeting rules (see the stored override); left out or empty: none. Valid alone, without a value.',
      ),
  })
  .strict();
export type SetSettingDto = z.infer<typeof setSettingSchema>;

export const unsetSettingQuerySchema = z
  .object({
    scope: z.enum(SETTING_SCOPES).default('tenant'),
    scopeId: z.string().max(100).optional(),
  })
  .strict();

export const setMineSchema = z.object({ value: z.unknown() }).strict();

/** What the operators set for every tenant (PUT /settings/{key}/platform). */
export const setPlatformSettingSchema = z
  .object({
    value: z
      .unknown()
      .optional()
      .describe(
        "The value, checked by the setting's schema; left out with `rollout`: the flag's rollout alone applies.",
      ),
    enforced: z
      .boolean()
      .default(false)
      .describe(
        "true: beats every tenant's, unit's and principal's value (a kill switch; needs a value); false: the default for every tenant that set nothing.",
      ),
    rollout: z
      .int()
      .min(0)
      .max(100)
      .nullable()
      .optional()
      .describe(
        'Flags: the percentage of principals it is on for in every tenant that set nothing (each tenant drawn apart).',
      ),
    rules: rulesField
      .optional()
      .describe(
        "Flags: targeting rules across every tenant (no `role` condition: roles are a tenant's own); evaluated before the value and the rollout, below an enforced value.",
      ),
  })
  .strict();
export type SetPlatformSettingDto = z.infer<typeof setPlatformSettingSchema>;

export const platformSettingSchema = z.object({
  key: settingKey,
  value: z.unknown(),
  enforced: z.boolean(),
  rollout: z.int().min(0).max(100).nullable(),
  rules: rulesField,
  updatedBy: z.string(),
  updatedAt: z.iso.datetime(),
});
