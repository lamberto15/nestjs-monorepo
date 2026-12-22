import {
  I18nStandardSchemaValidationPipe,
  translateStandardSchemaIssues,
} from '@nestjs/i18n';
import type { StandardSchemaV1 } from '@standard-schema/spec';

/** What is said of a text PostgreSQL can't store (in a request, the `validation` catalog's `nul_character`). */
export const NUL_REFUSED = 'must not contain a NUL character';

const hasNul = (value: unknown) =>
  typeof value === 'string' && value.includes('\0');

type Holder = Record<string | number, unknown>;

/** An object or a list: what holds other values. */
const isHolder = (value: unknown): value is Holder =>
  typeof value === 'object' && value !== null;

/**
 * The path to the first text or key of `value` (parsed JSON) that holds a
 * NUL character, which neither `text` nor `jsonb` can store; undefined when
 * none does.
 */
export function nulPath(value: unknown): string[] | undefined {
  type Step = { holder: Holder; key?: string | number; up?: Step };
  if (!isHolder(value)) return hasNul(value) ? [] : undefined;
  // A list that grows as it is read, and linked steps: a body may nest deeper than the call stack.
  // Only what holds others is listed: a body of a few MB may be two million numbers.
  const steps: Step[] = [{ holder: value }];
  for (const at of steps) {
    const { holder } = at;
    const keys = Array.isArray(holder) ? undefined : Object.keys(holder);
    const count = keys?.length ?? (holder.length as number);
    for (let i = 0; i < count; i++) {
      const key = keys?.[i] ?? i;
      const item = holder[key];
      if (hasNul(key) || hasNul(item)) {
        const path = [String(key)];
        for (let step = at; step.up; step = step.up) {
          path.push(String(step.key));
        }
        return path.reverse();
      }
      if (isHolder(item)) steps.push({ holder: item, key, up: at });
    }
  }
  return undefined;
}

/**
 * The global validation pipe: `@nestjs/i18n`'s, refusing first a NUL
 * character anywhere in the body, query or parameter. Written once here, no
 * schema has to say it of each of its texts.
 */
export class RequestValidationPipe extends I18nStandardSchemaValidationPipe {
  protected override async validate<T = unknown>(
    value: unknown,
    schema: StandardSchemaV1,
    options?: Record<string, unknown>,
  ): Promise<StandardSchemaV1.Result<T>> {
    const path = nulPath(value);
    if (!path) return super.validate(value, schema, options);
    const issue = { code: 'nul_character', path, message: NUL_REFUSED };
    return { issues: translateStandardSchemaIssues([issue]) };
  }
}
