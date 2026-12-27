import type { z } from 'zod';
import type { AnyField } from '../fields/field.js';
import type { RecordDeclaration } from '../records/record.js';
import { recordSchemas } from '../records/record.schemas.js';
import type { RecordRegistration } from '../records/records.service.js';
import type { ImportColumn, TransferColumn } from './data-transfer.types.js';
import { columnsOf } from './import-columns.js';

/**
 * How a record goes into a file and comes back, from its declaration: the
 * columns of an export (what its list shows, as the API shows it), the row
 * schema of an import (its create body), the columns a matched import may
 * find a record by, and a file's text cells as that body takes them.
 */

/** A shown value as text a person reads: a tag list as `Urgent, Q3`, a money object as `12.50 EUR`. */
function shownValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map((item: unknown) =>
        item && typeof item === 'object' && 'name' in item
          ? String((item as { name: unknown }).name)
          : typeof item === 'object'
            ? JSON.stringify(item)
            : String(item as string | number | boolean),
      )
      .join(', ');
  }
  return value;
}

const money = (value: unknown) => {
  const amount = value as { amount: string; currency: string } | null;
  return amount ? `${amount.amount} ${amount.currency}` : '';
};

function fieldTransferColumn(
  name: string,
  f: AnyField,
  prefix?: string,
): TransferColumn {
  const key = prefix ? `${prefix}.${name}` : name;
  if (f.kind === 'money') {
    return { key, value: (row) => money(row[key]) };
  }
  if (f.kind === 'datetime') return { key, type: 'datetime' };
  if (f.kind === 'date') return { key, type: 'date' };
  return { key };
}

/**
 * The columns of an export: the id, every field (money as `12.50 EUR`,
 * date-times in the reader's zone), what the record's add-ons show
 * (`number`, `tags`), the owner, the unit and the creation time.
 */
export function exportColumns(
  registration: RecordRegistration,
): TransferColumn[] {
  const { fields } = registration.declaration;
  const shows = registration.extensions.flatMap((hooks) => hooks.shows ?? []);
  return [
    { key: 'id' },
    ...Object.entries(fields).map(([name, f]) => fieldTransferColumn(name, f)),
    ...shows.map((key): TransferColumn => ({
      key,
      value: (row) => shownValue(row[key]),
    })),
    // By name (RecordTransfers.withNames()): a person's, a unit's.
    { key: 'ownerId', header: 'owner' },
    ...(registration.declaration.unit
      ? [{ key: 'unitId', header: 'unit' }]
      : []),
    { key: 'createdAt', type: 'datetime' },
  ];
}

/** Export columns for an embedded child record, prefixed `<prefix>.<field>` with its parent FK omitted. */
export function exportChildColumns(
  child: RecordRegistration,
  prefix: string,
  parentField: string,
): TransferColumn[] {
  const { fields } = child.declaration;
  const shows = child.extensions.flatMap((hooks) => hooks.shows ?? []);
  return [
    { key: `${prefix}.id` },
    ...Object.entries(fields)
      .filter(([name]) => name !== parentField)
      .map(([name, f]) => fieldTransferColumn(name, f, prefix)),
    ...shows.map((key): TransferColumn => {
      const prefixed = `${prefix}.${key}`;
      return { key: prefixed, value: (row) => shownValue(row[prefixed]) };
    }),
    ...(child.declaration.unit
      ? [{ key: `${prefix}.unitId`, header: `${prefix}.unit` }]
      : []),
  ];
}

/** First non-readOnly field unique within `parentField`, used to match/diff embedded children on update. */
export function uniqueWithinKey(
  declaration: RecordDeclaration,
  parentField: string,
): string | undefined {
  return Object.entries(declaration.fields).find(
    ([, f]) =>
      f.options.unique &&
      f.options.uniqueWithin === parentField &&
      !f.options.readOnly,
  )?.[0];
}

/** An import row: the record's create body (its fields, read-only ones left out, and the unit it may name). */
export const importSchema = (declaration: RecordDeclaration): z.ZodObject =>
  recordSchemas(declaration).create as unknown as z.ZodObject;

/** The columns of an import row. Money, an object in a body, is one cell of text in a file (`cellValue()`). */
export const importColumns = (declaration: RecordDeclaration): ImportColumn[] =>
  columnsOf(importSchema(declaration)).map((column) =>
    declaration.fields[column.name]?.kind === 'money'
      ? {
          ...column,
          description:
            column.description ?? 'An amount and its currency: 12.50 EUR.',
          example: '12.50 EUR',
        }
      : column,
  );

/**
 * The columns a matched import may find a record by: its id, and its unique
 * fields (not one unique only within another field: alone it finds several).
 */
export const matchKeys = (declaration: RecordDeclaration) => [
  'id',
  ...Object.entries(declaration.fields)
    .filter(
      ([, f]) =>
        f.options.unique && !f.options.uniqueWithin && !f.options.readOnly,
    )
    .map(([name]) => name),
];

const INTEGER = /^-?\d+$/;
const MONEY = /^(-?\d+(?:\.\d+)?)\s+([A-Za-z]{3})$/;

/** One cell's text as the field's body takes it; left as it is when it doesn't fit (the schema says why). */
function cellValue(f: AnyField, text: string): unknown {
  switch (f.kind) {
    case 'int':
      return INTEGER.test(text) ? Number(text) : text;
    case 'bool':
      return /^true$/i.test(text) ? true : /^false$/i.test(text) ? false : text;
    case 'money': {
      const match = MONEY.exec(text);
      return match
        ? { amount: match[1]!, currency: match[2]!.toUpperCase() }
        : text;
    }
    case 'json':
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    default:
      return text;
  }
}

/**
 * A file's row as the record's create body: each field's cell converted
 * (files bring text), an empty cell left out (it sets nothing, so it needs
 * no permission), and what is no field (`owner`, `createdAt` of an
 * export) dropped. Only a new record names its unit: a `matched` one keeps
 * its own, as in a PATCH.
 */
export function bodyOf(
  declaration: RecordDeclaration,
  record: Record<string, unknown>,
  { matched = false } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(declaration.fields)) {
    const value = record[name];
    if (value === undefined || value === '' || f.options.readOnly) continue;
    body[name] = typeof value === 'string' ? cellValue(f, value) : value;
  }
  if (!matched && declaration.unit === 'fromRequest' && record.unitId) {
    body.unitId = record.unitId;
  }
  return body;
}
