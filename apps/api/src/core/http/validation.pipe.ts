import {
  I18nStandardSchemaValidationPipe,
  translateStandardSchemaIssues,
} from '@nestjs/i18n';
import type { StandardSchemaV1 } from '@standard-schema/spec';

/** What is said of a text PostgreSQL can't store (in a request, the `validation` catalog's `nul_character`). */
export const NUL_REFUSED = 'must not contain a NUL character';

const hasNul = (value: unknown) =>
  typeof value === 'string' && value.includes('\0');

/**
 * The path to the first text or key of `value` (parsed JSON) that holds a
 * NUL character, which neither `text` nor `jsonb` can store; undefined when
 * none does.
 */
export function nulPath(value: unknown): string[] | undefined {
  type Step = { value: unknown; key?: string; up?: Step };
  // A list that grows as it is read, and linked steps: a body may nest deeper than the call stack.
  const steps: Step[] = [{ value }];
  for (const at of steps) {
    if (hasNul(at.key) || hasNul(at.value)) {
      const path: string[] = [];
      for (let step: Step | undefined = at; step?.up; step = step.up) {
        path.push(step.key!);
      }
      return path.reverse();
    }
    if (typeof at.value !== 'object' || at.value === null) continue;
    for (const [key, item] of Object.entries(at.value)) {
      steps.push({ value: item, key, up: at });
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
