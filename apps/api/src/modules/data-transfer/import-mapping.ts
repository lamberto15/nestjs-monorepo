import type { ImportColumn } from './data-transfer.types.js';
import { isTimeZone } from '../../core/time/zoned-time.js';

/**
 * How an import's file columns map to the record's: each file header to a
 * column of the template, or null to ignore it. A header the mapping doesn't
 * name keeps its own name. A date-time target may carry the zone of the
 * file's times, as a template's header does: `dueAt (Asia/Dubai)`.
 */
export type ImportMapping = Record<string, string | null>;

const ZONED_HEADER = /^(.+) \(([^()]+)\)$/;

/** The column a header names, and the zone of its times for a date-time column (`createdAt (Asia/Dubai)`). */
export function headerColumn(header: string): { key: string; zone?: string } {
  const zoned = ZONED_HEADER.exec(header);
  return zoned && isTimeZone(zoned[2]!)
    ? { key: zoned[1]!, zone: zoned[2]! }
    : { key: header };
}

/** A mapping that can't be applied to the file (the import fails with this reason). */
export class MappingError extends Error {}

/**
 * Prefixed target keys (`<prefix>.<field>`) that may appear multiple times
 * because only a single field of that embedded child prefix (other than `id`)
 * is present or mapped.
 */
export function singleFieldChildTargets(
  keys: readonly string[],
  repeatablePrefixes?: ReadonlySet<string>,
): ReadonlySet<string> {
  if (!repeatablePrefixes?.size) return new Set();
  const fieldsByPrefix = new Map<string, Set<string>>();
  for (const key of keys) {
    const dot = key.indexOf('.');
    if (dot <= 0) continue;
    const prefix = key.slice(0, dot);
    if (!repeatablePrefixes.has(prefix)) continue;
    const field = key.slice(dot + 1);
    const set = fieldsByPrefix.get(prefix) ?? new Set<string>();
    set.add(field);
    fieldsByPrefix.set(prefix, set);
  }
  const repeatable = new Set<string>();
  for (const [prefix, fields] of fieldsByPrefix) {
    if (fields.size === 1) {
      const [only] = fields;
      if (only && only !== 'id') repeatable.add(`${prefix}.${only}`);
    }
  }
  return repeatable;
}

/**
 * The file's headers as the import reads them: renamed by the mapping,
 * `null` where it ignores a column. Two columns that end up with one name
 * are refused (their values would overwrite each other), except single-field
 * embedded child columns.
 */
export function renameHeaders(
  headers: readonly string[],
  mapping: ImportMapping | undefined,
  repeatablePrefixes?: ReadonlySet<string>,
): (string | null)[] {
  const renamed = headers.map((header) =>
    mapping && Object.hasOwn(mapping, header) ? mapping[header]! : header,
  );
  const nonEmptyKeys = renamed
    .filter((header): header is string => header !== null && header !== '')
    .map((header) => headerColumn(header).key);
  const repeatable = singleFieldChildTargets(nonEmptyKeys, repeatablePrefixes);
  const seen = new Set<string>();
  for (const key of nonEmptyKeys) {
    if (seen.has(key) && !repeatable.has(key)) {
      throw new MappingError(`More than one column of the file is "${key}".`);
    }
    seen.add(key);
  }
  return renamed.map((header) => (header === '' ? null : header));
}

/**
 * The problems of a mapping against the columns a principal may fill: a
 * target that is not one, the same target twice (unless it is the sole mapped
 * field of an embedded child table), or a zone on a column that isn't a
 * date-time. Empty: it is valid.
 */
export function mappingProblems(
  mapping: ImportMapping,
  columns: readonly ImportColumn[],
  repeatablePrefixes?: ReadonlySet<string>,
): string[] {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const problems: string[] = [];
  const mappedKeys = Object.values(mapping)
    .filter((target): target is string => target !== null)
    .map((target) => headerColumn(target).key);
  const repeatable = singleFieldChildTargets(mappedKeys, repeatablePrefixes);
  const used = new Map<string, string>();
  for (const [header, target] of Object.entries(mapping)) {
    if (target === null) continue;
    const { key, zone } = headerColumn(target);
    const column = byName.get(key);
    if (!column) {
      problems.push(`"${header}" maps to "${key}", which you cannot import.`);
      continue;
    }
    if (zone && column.type !== 'datetime') {
      problems.push(`"${key}" is not a date-time column: it takes no zone.`);
    }
    const first = used.get(key);
    if (first !== undefined) {
      if (!repeatable.has(key)) {
        problems.push(`"${first}" and "${header}" both map to "${key}".`);
      }
    } else {
      used.set(key, header);
    }
  }
  return problems;
}

/** The targets of a mapping that are no longer columns the principal may fill. */
export function staleTargets(
  mapping: ImportMapping,
  columns: readonly ImportColumn[],
): string[] {
  const names = new Set(columns.map((column) => column.name));
  return Object.values(mapping)
    .filter((target): target is string => target !== null)
    .map((target) => headerColumn(target).key)
    .filter((key) => !names.has(key));
}
