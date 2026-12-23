import { globSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getViewConfig, type PgView } from 'drizzle-orm/pg-core';
import type { ReaderRole } from './roles.js';

/**
 * A read-only role for something outside the app (a BI tool, a reporting
 * service, a proxy) that reads views and nothing else, declared in a
 * module's `<name>.readers.ts` next to its views. The migrate step makes it
 * (roles.ts): LOGIN, no BYPASSRLS, member of nothing, SELECT on these views
 * alone; a grant no longer declared is taken back.
 *
 * Row-level security still binds it: a view runs as its owner (the
 * tables' owner, the migrations' role), who is bound too (forced), so a
 * view over tenant tables shows a session nothing until it names a tenant,
 * `select set_config('app.tenant_id', '<tenant id>', false)`, and then that
 * tenant's rows alone. An owner that is a superuser or has BYPASSRLS is not
 * bound, nor is the view then (the migrate step says so). A view over
 * tables without a wall shows every row.
 * The wall is against bugs, not against a reader that knows a tenant's id:
 * give a reader views of what it may see whichever tenant it names.
 */
export interface DatabaseReader {
  /** The PostgreSQL role it logs in as: none of the app's. */
  role: string;
  views: PgView[];
  /**
   * When true, the reader's views read across every tenant instead of behind
   * row-level security. The migrate step mirrors each view into a dedicated
   * schema owned by the maintenance role (`BYPASSRLS`, `security_barrier =
   * true`), keeps the runtime app role out of it, and puts that schema first
   * on the reader's `search_path`. Requires `DATABASE_MAINTENANCE_URL`.
   */
  acrossTenants?: boolean;
  /**
   * Its password: a `secret()` variable of the module's `*.config.ts`
   * (`<NAME>_FILE` works). Unset: the role is neither made nor changed.
   */
  password: () => string | undefined;
}

/** Declares a reader: every export of a `*.readers.ts` file is one. */
export const databaseReader = (reader: DatabaseReader) => reader;

/**
 * Every reader the app declares: the exports of the `*.readers.ts` files
 * (`.js` once built) under `root`, found by glob as drizzle-kit finds the
 * tables, so no file lists them.
 */
export async function findDatabaseReaders(
  root = fileURLToPath(new URL('../../', import.meta.url)),
): Promise<DatabaseReader[]> {
  const readers: DatabaseReader[] = [];
  for (const file of globSync('**/*.readers.{js,ts}', { cwd: root }).sort()) {
    const exports = (await import(
      pathToFileURL(join(root, file)).href
    )) as Record<string, DatabaseReader>;
    readers.push(...Object.values(exports));
  }
  return readers;
}

/** The readers with a password, as roles.ts makes them; the others are logged and left alone. */
export function readerRoles(
  readers: DatabaseReader[],
  log: (line: string) => void,
): ReaderRole[] {
  return readers.flatMap((reader) => {
    const password = reader.password();
    if (!password) {
      log(`Reader "${reader.role}" left alone: its password is not set.`);
      return [];
    }
    return [
      {
        role: reader.role,
        password,
        acrossTenants: Boolean(reader.acrossTenants),
        views: reader.views.map((view) => {
          const { name, schema } = getViewConfig(view);
          return { schema: schema ?? 'public', name };
        }),
      },
    ];
  });
}
