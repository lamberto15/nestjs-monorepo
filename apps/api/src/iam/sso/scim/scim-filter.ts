import { and, type Column, eq, type SQL, sql } from 'drizzle-orm';
import { type Filter, parse } from 'scim2-parse-filter';
import { ScimException } from './scim-error.filter.js';

/** An attribute a list may be filtered on: its column, and whether it compares ignoring case. */
export interface FilterAttribute {
  column: Column | SQL;
  caseInsensitive?: boolean;
  /** A uuid column: another value matches nothing (never a database error). */
  uuid?: boolean;
  /** A boolean column: compared with `true` or `false` only (a string would be a database error). */
  boolean?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether scim2-parse-filter may read it, a filter or a path with one: each line break doubles the time it takes. */
export const isParsable = (text: string) =>
  text.length <= 1000 && !/\p{Cc}/u.test(text);

/** A filter's text parsed (scim2-parse-filter); a 400 `invalidFilter` when it isn't one. */
export function parseFilter(filter: string): Filter {
  if (!isParsable(filter)) {
    throw new ScimException(
      400,
      'A filter has at most 1,000 characters, and no line break or other control character.',
      'invalidFilter',
    );
  }
  try {
    return parse(filter);
  } catch {
    throw new ScimException(400, 'The filter is invalid.', 'invalidFilter');
  }
}

/**
 * A SCIM `filter` (RFC 7644 §3.4.2.2) as a `where` clause: parsed by
 * scim2-parse-filter, then the subset identity providers send when they
 * look a resource up before creating it (`userName eq "…"`,
 * `externalId eq "…"`, `displayName eq "…"`, joined with `and`), on the
 * attributes given. Anything else is a 400 `invalidFilter`, never a
 * filter silently ignored (which would answer every resource).
 */
export function scimFilter(
  filter: string | undefined,
  attributes: Record<string, FilterAttribute>,
): SQL | undefined {
  if (filter === undefined || filter.trim() === '') {
    return undefined;
  }
  const parsed = parseFilter(filter);
  const byName = new Map(
    Object.entries(attributes).map(([name, attribute]) => [
      name.toLowerCase(),
      attribute,
    ]),
  );
  const translate = (node: Filter): SQL => {
    if (node.op === 'and') {
      return and(...node.filters.map(translate)) as SQL;
    }
    if (node.op === 'eq') {
      const attribute = byName.get(node.attrPath.toLowerCase());
      if (!attribute) {
        throw new ScimException(
          400,
          `Filtering on ${node.attrPath} isn't supported.`,
          'invalidFilter',
        );
      }
      const value = node.compValue;
      // A column or an expression (the userName's coalesce), alike to eq().
      const column = sql`${attribute.column}`;
      if (typeof value === 'boolean' && attribute.boolean) {
        return eq(column, value);
      }
      if (typeof value !== 'string' || attribute.boolean) {
        throw new ScimException(
          400,
          `${node.attrPath} compares with a ${attribute.boolean ? 'boolean' : 'string'}.`,
          'invalidFilter',
        );
      }
      if (attribute.uuid && !UUID.test(value)) {
        return sql`false`;
      }
      return attribute.caseInsensitive
        ? eq(sql`lower(${attribute.column})`, value.toLowerCase())
        : eq(column, value);
    }
    throw new ScimException(
      400,
      `The operator "${node.op}" isn't supported: "eq", joined with "and".`,
      'invalidFilter',
    );
  };
  return translate(parsed);
}

/** `startIndex` (1-based) and `count` of a list (RFC 7644 §3.4.2.4), bounded. */
export function scimPage(startIndex?: number, count?: number) {
  const start = Math.max(1, Math.trunc(startIndex ?? 1));
  const size = Math.min(200, Math.max(0, Math.trunc(count ?? 100)));
  return { offset: start - 1, limit: size, startIndex: start };
}
