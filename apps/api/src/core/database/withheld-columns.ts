import { globSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getColumns } from 'drizzle-orm';
import {
  getTableConfig,
  type PgColumn,
  type PgTable,
} from 'drizzle-orm/pg-core';
import type { WithheldColumnRule } from './roles.js';

export type WithholdPrivilege = 'select' | 'update';

type Entry = {
  schema: string;
  table: string;
  columns: Set<string>;
  privileges: Set<WithholdPrivilege>;
};

const declared = new Map<string, Entry>();
const byTable = new WeakMap<PgTable, ReadonlySet<string>>();

/**
 * Withholds `columns` of `table` from the runtime app role (`DATABASE_URL`).
 * Declare next to the table in `*.tables.ts`, like `secretColumns()`:
 *
 * ```ts
 * withholdColumns(credentials, [credentials.privateKey]);
 * ```
 *
 * During migrate (`roles.ts`), the app role loses table-level `SELECT` (and
 * `UPDATE` when listed in `privileges`) on `table` and receives column-level
 * grants on every other column instead. The maintenance role keeps full
 * access. A runtime query referencing a withheld column fails with `42501`.
 *
 * @public
 */
export function withholdColumns(
  table: PgTable,
  columns: readonly PgColumn[],
  {
    privileges = ['select'],
  }: { privileges?: readonly WithholdPrivilege[] } = {},
) {
  if (columns.length === 0) {
    throw new Error('withholdColumns(): pass at least one column.');
  }
  const properties = Object.entries(getColumns(table));
  const tableColumns = columns.map((column) => {
    const found = properties.find(([, candidate]) => candidate === column);
    if (!found) {
      throw new Error('withholdColumns(): a column of another table.');
    }
    return { property: found[0], columnName: column.name };
  });
  const config = getTableConfig(table);
  const schema = config.schema ?? 'public';
  const key = `${schema}.${config.name}`;
  const entry = declared.get(key) ?? {
    schema,
    table: config.name,
    columns: new Set<string>(),
    privileges: new Set<WithholdPrivilege>(),
  };
  for (const { columnName } of tableColumns) {
    entry.columns.add(columnName);
  }
  for (const privilege of privileges) {
    entry.privileges.add(privilege);
  }
  declared.set(key, entry);
  byTable.set(
    table,
    new Set([
      ...(byTable.get(table) ?? []),
      ...tableColumns.map((item) => item.property),
    ]),
  );
}

/**
 * The Drizzle property names withheld from the runtime role on `table`.
 *
 * @public
 */
export const withheldColumnsOf = (table: PgTable): ReadonlySet<string> =>
  byTable.get(table) ?? new Set();

/** Converts declared `withholdColumns()` rules into the shape `ensureRoles()` applies. */
export function allWithheldColumns(): WithheldColumnRule[] {
  return [...declared.values()].map((entry) => ({
    schema: entry.schema,
    table: entry.table,
    columns: [...entry.columns].sort(),
    privileges: [...entry.privileges].sort() as WithholdPrivilege[],
  }));
}

/**
 * Loads every `*.tables.{js,ts}` under `root` so `withholdColumns()` calls
 * register before `ensureRoles()` runs (e.g. from `node dist/migrate`).
 */
export async function findWithheldColumns(
  root = fileURLToPath(new URL('../../', import.meta.url)),
): Promise<WithheldColumnRule[]> {
  for (const file of globSync('**/*.tables.{js,ts}', { cwd: root }).sort()) {
    await import(pathToFileURL(join(root, file)).href);
  }
  return allWithheldColumns();
}
