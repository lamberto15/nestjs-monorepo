import type { RecordDeclaration } from '../records/record.js';
import { matchKeys } from './record-transfer.js';

/** Safety ceiling on child rows inside a single contiguous parent group. */
export const MAX_CHILDREN_PER_PARENT = 1_000;

export interface SplitChildCells {
  raw: Record<string, unknown>;
  childId?: string;
  hasData: boolean;
}

export const isBlankCell = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'string' && value.trim() === '');

/** Whether a cell, or one of a repeated header's, holds something. */
export const hasValue = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some((item) => !isBlankCell(item))
    : !isBlankCell(value);

/** A cell as text: two that are equal hold the same key. */
export const cellComparable = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : JSON.stringify(value ?? '');

/**
 * Separates mapped columns starting with `<prefix>.` from the parent record.
 * A child entry sets `hasData` whenever at least one prefixed cell is non-blank.
 */
export function splitRowByPrefixes(
  record: Record<string, unknown>,
  prefixes: ReadonlySet<string>,
): {
  parentRecord: Record<string, unknown>;
  childrenByPrefix: Map<string, SplitChildCells>;
} {
  const parentRecord: Record<string, unknown> = {};
  const childrenByPrefix = new Map<string, SplitChildCells>();
  for (const prefix of prefixes) {
    childrenByPrefix.set(prefix, { raw: {}, hasData: false });
  }
  for (const [key, value] of Object.entries(record)) {
    const dot = key.indexOf('.');
    if (dot > 0) {
      const prefix = key.slice(0, dot);
      const entry = childrenByPrefix.get(prefix);
      if (entry) {
        const field = key.slice(dot + 1);
        entry.raw[field] = value;
        if (hasValue(value)) {
          entry.hasData = true;
          if (field === 'id' && !Array.isArray(value)) {
            entry.childId = cellComparable(value);
          }
        }
        continue;
      }
    }
    parentRecord[key] = value;
  }
  return { parentRecord, childrenByPrefix };
}

/** Whether any writable field, custom field, or `matchOn` column on the parent side is non-blank. */
export function parentHasData(
  parentRecord: Record<string, unknown>,
  declaration: RecordDeclaration,
  matchOn?: string,
): boolean {
  for (const [key, value] of Object.entries(parentRecord)) {
    if (isBlankCell(value)) continue;
    if (key === matchOn) return true;
    if (key.startsWith('custom.')) return true;
    const field = declaration.fields[key];
    if (field && !field.options.readOnly) return true;
  }
  return false;
}

/**
 * Whether `nextRaw` continues `firstRaw` contiguously by sharing the same
 * non-blank key (`matchOn` when updating, else a declared non-id unique key).
 */
export function isContiguousKeyContinuation(
  firstRaw: Record<string, unknown>,
  nextRaw: Record<string, unknown>,
  declaration: RecordDeclaration,
  matchOn?: string,
): boolean {
  if (matchOn) {
    const a = firstRaw[matchOn];
    const b = nextRaw[matchOn];
    return (
      !isBlankCell(a) &&
      !isBlankCell(b) &&
      cellComparable(a) === cellComparable(b)
    );
  }
  for (const key of matchKeys(declaration)) {
    if (key === 'id') continue;
    const a = firstRaw[key];
    const b = nextRaw[key];
    if (
      !isBlankCell(a) &&
      !isBlankCell(b) &&
      cellComparable(a) === cellComparable(b)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns non-blank parent fields on a continuation row that conflict with
 * the group's initial parent row, the unit of a new record among them (one
 * `matchOn` finds keeps its own).
 */
export function parentFieldConflicts(
  firstRaw: Record<string, unknown>,
  nextRaw: Record<string, unknown>,
  declaration: RecordDeclaration,
  matchOn?: string,
): { field: string; message: string }[] {
  const namesUnit = declaration.unit === 'fromRequest' && !matchOn;
  const conflicts: { field: string; message: string }[] = [];
  for (const [key, nextVal] of Object.entries(nextRaw)) {
    if (isBlankCell(nextVal)) continue;
    const own = key.startsWith('custom.') || (namesUnit && key === 'unitId');
    const field = declaration.fields[key];
    if (!own && (!field || field.options.readOnly)) continue;
    const firstVal = firstRaw[key];
    if (cellComparable(firstVal) !== cellComparable(nextVal)) {
      conflicts.push({
        field: key,
        message: 'Conflicts with the group parent value.',
      });
    }
  }
  return conflicts;
}

/**
 * Expands a single child column's repeated headers (arrays) and optional
 * cell delimiter into separate child objects; leaves 2+ column child tables
 * untouched as a single entry.
 */
export function expandChildEntries(
  raw: Record<string, unknown>,
  delimiter?: string,
): Record<string, unknown>[] {
  const keys = Object.keys(raw);
  if (keys.length === 1 && keys[0] !== 'id') {
    const field = keys[0]!;
    const value = raw[field];
    const items = Array.isArray(value) ? value : [value];
    const expanded = delimiter
      ? items.flatMap((item) =>
          typeof item === 'string'
            ? item.split(delimiter).map((part) => part.trim())
            : [item],
        )
      : items;
    return expanded
      .filter((item) => !isBlankCell(item))
      .map((item) => ({ [field]: item }));
  }
  return Object.values(raw).some((value) => !isBlankCell(value)) ? [raw] : [];
}
