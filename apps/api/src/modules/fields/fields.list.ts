import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { type AnyField, type Fields, referencedSubject } from './field.js';

/**
 * The list's filters and sorts of each field (core/http/list-query.ts's
 * `listQuery` entries), spread into a record's list declaration. A money
 * field filters by its currency; JSON fields don't filter. Apart from
 * fields.ts: list-query.ts reaches Nest, which the tables must not.
 * A sort is opt-in (`.sortable()`, with its index). `contains` stays on
 * text: no btree index serves `ILIKE '%x%'` (and pg_trgm isn't installed),
 * so it reads the rows the tenant wall and the access filter leave, as the
 * web's text filter; `?q=` (full text, a GIN index) is the indexed search.
 */
const ENTRIES: Record<
  AnyField['kind'],
  ((f: AnyField) => { type: string; ops: string[] }) | null
> = {
  string: () => ({
    type: 'string',
    ops: ['eq', 'contains', 'startsWith'],
  }),
  text: () => ({ type: 'string', ops: ['contains'] }),
  int: () => ({
    type: 'number',
    ops: ['eq', 'gt', 'gte', 'lt', 'lte', 'between'],
  }),
  decimal: () => ({
    type: 'number',
    ops: ['gt', 'gte', 'lt', 'lte'],
  }),
  money: () => ({ type: 'string', ops: ['eq', 'in'] }),
  bool: () => ({ type: 'boolean', ops: ['eq'] }),
  date: () => ({
    type: 'date',
    ops: ['eq', 'gt', 'gte', 'lt', 'lte', 'between'],
  }),
  datetime: () => ({
    type: 'datetime',
    ops: ['gt', 'gte', 'lt', 'lte', 'between'],
  }),
  enum: () => ({
    type: 'enum',
    ops: ['eq', 'ne', 'in', 'notIn'],
  }),
  json: null,
  ref: () => ({ type: 'uuid', ops: ['eq', 'in'] }),
  user: () => ({ type: 'string', ops: ['eq', 'in'] }),
};

/** The subject a reference field's values are ids of (the `ref` of its list entry). */
function refOf(name: string, f: AnyField) {
  const subject = referencedSubject(f);
  if (!subject) {
    throw new Error(
      `${name}: the table it references isn't a record's: name its subject, field.ref(() => table, 'Subject').`,
    );
  }
  return subject;
}

/** The fields' list entries: `listQuery({ ...fieldList(F, table), ownerId: …, createdAt: … })`. */
export function fieldList(fields: Fields, table: Record<string, AnyPgColumn>) {
  const entries: Record<string, Record<string, unknown>> = {};
  for (const [name, f] of Object.entries(fields)) {
    const entry = ENTRIES[f.kind]?.(f);
    if (!entry) continue;
    const key = f.kind === 'money' ? `${name}Currency` : name;
    entries[key] = {
      column: table[key],
      ...entry,
      // The currency is part of the money field's value: its permission covers it.
      ...(f.kind === 'money' && { reads: [name] }),
      ops: f.options.optional
        ? [...new Set([...entry.ops, 'isNull'])]
        : entry.ops,
      ...(f.kind === 'enum' && { values: f.options.values }),
      // Only with its index (`.sortable()`, fieldExtras): never a scan per page.
      ...(f.options.sortable && { sortable: true }),
      // A reference's values are ids of the records it points at: clients show a picker of them.
      ...(f.kind === 'ref' && { ref: refOf(name, f) }),
      // A person's key: clients name them and pick them as they do an owner.
      ...(f.kind === 'user' && { ref: 'principal' }),
    };
  }
  // The list's entry types are checked where the record declares its list.
  return entries as Record<string, never>;
}
