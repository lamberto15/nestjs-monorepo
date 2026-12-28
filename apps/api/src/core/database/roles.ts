import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { Client, type ClientBase, escapeIdentifier, escapeLiteral } from 'pg';
import { MONTHS_SCHEMA } from './months.js';

/**
 * The roles of one database (README.md, "Roles"): the owner's, which owns
 * the tables and runs the migrations; the app's, which api and worker
 * connect as; and, when given, the maintenance role's, for work across
 * every tenant. Same server, same database.
 */
export type DatabaseUrls = {
  ownerUrl: string;
  appUrl: string;
  maintenanceUrl?: string;
};

type Credentials = { role: string; password: string; database: string };

/** A declared outside reader (readers.ts) with its password: SELECT on these views alone. */
export type ReaderRole = {
  role: string;
  password: string;
  views: { schema: string; name: string }[];
  acrossTenants?: boolean;
};

/** Columns withheld from the runtime app role (`withholdColumns()`, withheld-columns.ts). */
export type WithheldColumnRule = {
  schema: string;
  table: string;
  columns: string[];
  privileges: ('select' | 'update')[];
};

const READER_ACROSS_TENANTS_SCHEMA = 'reader_across_tenants';
/** Where a run makes the copies, before they are the readers'. */
const NEXT_COPIES_SCHEMA = 'reader_across_tenants_next';
/** Where the copies they replace go, until the queries that read them have ended. */
const LAST_COPIES_SCHEMA = 'reader_across_tenants_last';
const INSUFFICIENT_PRIVILEGE = '42501';
const DUPLICATE_OBJECT = '42710';
const INVALID_PASSWORD = '28P01';
const INVALID_AUTH_SPEC = '28000';

/**
 * Makes DATABASE_URL's role (and DATABASE_MAINTENANCE_URL's) fit, as the
 * owner, after every migration: the role exists with the URL's password; it
 * is no superuser, creates neither databases nor roles, is a member of no
 * role, owns nothing and may CREATE nowhere; it may read and write every
 * table and use every sequence of the app's schemas (`public` and the
 * owner's, not `drizzle`, the migrations' journal, nor the cross-tenant
 * copies'), today's and those the owner creates later
 * (ALTER DEFAULT PRIVILEGES). The app's role never bypasses row-level
 * security; the maintenance role must. Columns declared with
 * `withholdColumns()` are withheld from the app role via column-level
 * grants. Then `secure` (the tenant wall, core/tenancy) runs in the same
 * transaction, and none of that transaction commits unless all of it holds.
 * Before it, the cross-tenant copies (and the maintenance role they need)
 * are made in transactions of their own, in a schema no reader is let in;
 * that transaction puts them in the place of the last ones, so a reader has
 * the last ones until it commits, and keeps them if it fails. After it, the
 * passwords are checked and set.
 *
 * The declared readers (`readers`, readers.ts) are made the same way, as
 * neither superuser nor BYPASSRLS, with no TEMP privilege (PUBLIC's is
 * revoked once one is declared), and SELECT on their `security_barrier`
 * views alone. A reader with `acrossTenants: true` reads mirror views owned
 * by the maintenance role in `reader_across_tenants` (kept invisible to the
 * app role).
 */
export async function ensureRoles(
  urls: DatabaseUrls,
  secure: (
    owner: ClientBase,
    settings: { app: string; log: (line: string) => void },
  ) => Promise<void>,
  log: (line: string) => void = () => {},
  readerRoles: ReaderRole[] = [],
  withheldColumns: WithheldColumnRule[] = [],
) {
  const owner = credentials(urls.ownerUrl, 'DATABASE_OWNER_URL');
  const app = credentials(urls.appUrl, 'DATABASE_URL');
  const maintenance = urls.maintenanceUrl
    ? credentials(urls.maintenanceUrl, 'DATABASE_MAINTENANCE_URL')
    : undefined;
  if (owner.role === app.role) {
    throw new Error(
      `DATABASE_URL and DATABASE_OWNER_URL both connect as "${app.role}": the app would own its tables. Give the app a role of its own (core/database/README.md, "Roles").`,
    );
  }
  if (maintenance && [app.role, owner.role].includes(maintenance.role)) {
    throw new Error(
      `DATABASE_MAINTENANCE_URL connects as "${maintenance.role}", the role of DATABASE_URL or DATABASE_OWNER_URL: the maintenance role must be one of its own.`,
    );
  }
  const readers = readerRoles.map((reader) => ({
    ...reader,
    credentials: { ...reader, database: owner.database },
    url: withCredentials(urls.ownerUrl, reader),
  }));
  for (const reader of readers) {
    if (
      [app.role, owner.role, maintenance?.role].includes(reader.role) ||
      readers.filter((other) => other.role === reader.role).length > 1
    ) {
      throw new Error(
        `Reader "${reader.role}" is another role of the app, or declared twice: a reader is a role of its own.`,
      );
    }
  }
  const acrossTenantsReaders = readers.filter((reader) => reader.acrossTenants);
  if (acrossTenantsReaders.length > 0 && !maintenance) {
    throw new Error(
      `Cross-tenant reader "${acrossTenantsReaders[0]!.role}" requires DATABASE_MAINTENANCE_URL (BYPASSRLS) to own its views.`,
    );
  }

  const client = new Client({
    connectionString: urls.ownerUrl,
    application_name: 'migrate:roles',
  });
  await client.connect();
  const roles = [
    { credentials: app, bypassRls: false, withheld: withheldColumns },
    ...(maintenance
      ? [{ credentials: maintenance, bypassRls: true, withheld: [] }]
      : []),
  ];
  if (!maintenance) {
    log(
      'DATABASE_MAINTENANCE_URL is not set: the maintenance role is not made or granted, and work across every tenant (retention sweeps, notification digests, scheduled reports, job retries) is refused in a process without it.',
    );
  }
  const created = new Set<string>();
  const crossTenantViews = collectCrossTenantViews(acrossTenantsReaders);

  try {
    // What a run that failed or was stopped left.
    await dropSchemas(client, NEXT_COPIES_SCHEMA, LAST_COPIES_SCHEMA);
    if (maintenance && acrossTenantsReaders.length > 0) {
      const definitions = await prepareCrossTenantStage(
        client,
        owner,
        maintenance,
        readers,
        crossTenantViews,
        created,
        log,
      );
      await ensurePassword(
        client,
        maintenance,
        urls.maintenanceUrl!,
        created.has(maintenance.role),
        { tolerateHba: false, log },
      );
      await makeCrossTenantViews(
        urls.maintenanceUrl!,
        definitions,
        acrossTenantsReaders,
      );
    }

    await client.query('begin');
    // One bootstrap at a time (two deploys, or a deploy and a developer).
    await client.query(
      `select pg_advisory_xact_lock(hashtext('nestjs-monorepo:roles'))`,
    );
    const schemas = await applicationSchemas(client, owner.role);
    if (readers.length > 0) {
      await revokePublicTemp(client, owner, log);
    }
    for (const role of roles) {
      if (await ensureRole(client, role.credentials, role.bypassRls, log)) {
        created.add(role.credentials.role);
      }
      await grantConnect(client, role.credentials, log);
      for (const schema of schemas) {
        await grantSchema(
          client,
          owner.role,
          role.credentials.role,
          schema,
          role.withheld,
        );
      }
    }
    // A month of a table is emptied by its own name (emptyMonth()); nothing else goes past its table.
    if (maintenance && (await schemaExists(client, MONTHS_SCHEMA))) {
      const m = escapeIdentifier(maintenance.role);
      await client.query(
        `grant usage on schema ${MONTHS_SCHEMA} to ${m};
         grant truncate on all tables in schema ${MONTHS_SCHEMA} to ${m}`,
      );
    }
    await swapCrossTenantViews(client);
    if (await schemaExists(client, READER_ACROSS_TENANTS_SCHEMA)) {
      const s = escapeIdentifier(READER_ACROSS_TENANTS_SCHEMA);
      await client.query(`revoke all on schema ${s} from public`);
      await client.query(
        `revoke all on schema ${s} from ${escapeIdentifier(app.role)}`,
      );
      if (maintenance) {
        await client.query(
          `revoke create on schema ${s} from ${escapeIdentifier(maintenance.role)}`,
        );
      }
    }
    for (const reader of readers) {
      if (await ensureRole(client, reader.credentials, false, log)) {
        created.add(reader.role);
      }
      await grantConnect(client, reader.credentials, log);
      await revokeRoleTemp(client, owner.database, reader.role);
      await grantViews(client, reader, schemas);
      if (!reader.acrossTenants && (await bypassesWall(client))) {
        log(
          `Reader "${reader.role}" is not held to one tenant: its views run as "${owner.role}", which bypasses row-level security. Migrate as an owner that doesn't (core/database/README.md, "Roles").`,
        );
      }
    }
    await secure(client, { app: app.role, log });
    const allCheckedSchemas = (await schemaExists(
      client,
      READER_ACROSS_TENANTS_SCHEMA,
    ))
      ? [...schemas, READER_ACROSS_TENANTS_SCHEMA]
      : schemas;
    await assertFit(client, app.role, schemas, {
      writes: true,
      checkCreateSchemas: allCheckedSchemas,
      withheld: withheldColumns,
    });
    if (maintenance) {
      await assertFit(client, maintenance.role, schemas, {
        writes: true,
        checkCreateSchemas: allCheckedSchemas,
        allowedOwnedCrossTenantViews: crossTenantViews.map((v) => v.mirrorName),
      });
    }
    for (const reader of readers) {
      const grantedViews = reader.acrossTenants
        ? reader.views.map((view) => ({
            schema: READER_ACROSS_TENANTS_SCHEMA,
            name: view.name,
          }))
        : reader.views;
      await assertFit(client, reader.role, schemas, {
        writes: false,
        checkCreateSchemas: allCheckedSchemas,
        forbidTemp: owner,
        requireBarrierViews: grantedViews,
      });
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    await client.end().catch(() => undefined);
    throw error;
  }
  try {
    // After the commit: the check connects as the role, which needs the
    // committed grants. A password is set only when it doesn't work.
    for (const [role, url, tolerateHba] of [
      [app, urls.appUrl, false],
      ...(maintenance
        ? [[maintenance, urls.maintenanceUrl!, false] as const]
        : []),
      ...readers.map(
        (reader) => [reader.credentials, reader.url, true] as const,
      ),
    ] as const) {
      const isNew = created.has(role.role);
      const set = await ensurePassword(client, role, url, isNew, {
        tolerateHba,
        log,
      });
      log(
        `Role "${role.role}" ${isNew ? 'created' : 'checked'}${set ? ', password set' : ''}.`,
      );
    }
    // Waits for the queries that still read them; nobody waits behind it.
    await dropSchemas(client, LAST_COPIES_SCHEMA);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Drops schemas of the copies with what is in them: their owner may, though the views are the maintenance role's. */
async function dropSchemas(client: ClientBase, ...names: string[]) {
  await client.query(
    `drop schema if exists ${names.map(escapeIdentifier).join(', ')} cascade`,
  );
}

/**
 * Drops the cross-tenant readers' copies, as the owner, in the transaction
 * of a migration that changes a column they read, which PostgreSQL refuses
 * while they are there (migrations.ts). ensureRoles() makes them again.
 */
export const dropCrossTenantViews = (client: ClientBase) =>
  dropSchemas(
    client,
    READER_ACROSS_TENANTS_SCHEMA,
    NEXT_COPIES_SCHEMA,
    LAST_COPIES_SCHEMA,
  );

/** How many copies the cross-tenant readers have. */
export async function countCrossTenantViews(client: ClientBase) {
  const { rows } = await client.query<{ n: number }>(
    `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relkind = 'v'`,
    [READER_ACROSS_TENANTS_SCHEMA],
  );
  return rows[0]!.n;
}

/**
 * Puts the copies just made in the place of the last ones, in the caller's
 * transaction; with none made (no reader asks any more), the last ones only
 * go. By name: a rename waits for no query, and a query that began on the
 * last ones ends on them. From the commit on nobody is let in to those, so
 * a reader or a view no longer declared is out at once.
 */
async function swapCrossTenantViews(client: ClientBase) {
  const current = escapeIdentifier(READER_ACROSS_TENANTS_SCHEMA);
  if (await schemaExists(client, READER_ACROSS_TENANTS_SCHEMA)) {
    const { rows } = await client.query<{ role: string }>(
      `select distinct pg_get_userbyid(a.grantee) as role
       from pg_namespace n cross join lateral aclexplode(n.nspacl) a
       where n.nspname = $1 and a.grantee not in (0, n.nspowner)`,
      [READER_ACROSS_TENANTS_SCHEMA],
    );
    for (const { role } of rows) {
      await client.query(
        `revoke all on schema ${current} from ${escapeIdentifier(role)}`,
      );
    }
    await client.query(
      `alter schema ${current} rename to ${escapeIdentifier(LAST_COPIES_SCHEMA)}`,
    );
  }
  if (await schemaExists(client, NEXT_COPIES_SCHEMA)) {
    await client.query(
      `alter schema ${escapeIdentifier(NEXT_COPIES_SCHEMA)} rename to ${current}`,
    );
  }
}

type CrossTenantView = {
  sourceSchema: string;
  sourceName: string;
  mirrorName: string;
};

function collectCrossTenantViews(
  readers: readonly ReaderRole[],
): CrossTenantView[] {
  const byMirror = new Map<string, CrossTenantView>();
  for (const reader of readers) {
    for (const view of reader.views) {
      const existing = byMirror.get(view.name);
      if (existing && existing.sourceSchema !== view.schema) {
        throw new Error(
          `Cross-tenant view name collision for "${view.name}" across schemas "${existing.sourceSchema}" and "${view.schema}".`,
        );
      }
      byMirror.set(view.name, {
        sourceSchema: view.schema,
        sourceName: view.name,
        mirrorName: view.name,
      });
    }
  }
  return [...byMirror.values()];
}

async function prepareCrossTenantStage(
  client: ClientBase,
  owner: Credentials,
  maintenance: Credentials,
  readers: readonly (ReaderRole & { credentials: Credentials })[],
  views: readonly CrossTenantView[],
  created: Set<string>,
  log: (line: string) => void,
) {
  await client.query('begin');
  try {
    await client.query(
      `select pg_advisory_xact_lock(hashtext('nestjs-monorepo:roles'))`,
    );
    // pg_get_viewdef() leaves a name unqualified when it is on the search
    // path: with pg_catalog alone, every other name is written with its
    // schema, so the copies read the same tables whatever the maintenance
    // role's search_path.
    await client.query('set local search_path to pg_catalog');
    const definitions = new Map<string, string>();
    for (const view of views) {
      const { rows } = await client.query<{ def: string }>(
        `select pg_get_viewdef(c.oid, true) as def
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and c.relname = $2 and c.relkind = 'v'`,
        [view.sourceSchema, view.sourceName],
      );
      if (!rows[0]?.def) {
        throw new Error(
          `Cross-tenant view "${view.sourceSchema}.${view.sourceName}" does not exist.`,
        );
      }
      definitions.set(view.mirrorName, rows[0].def);
    }
    const schemas = await applicationSchemas(client, owner.role);
    if (await ensureRole(client, maintenance, true, log)) {
      created.add(maintenance.role);
    }
    await grantConnect(client, maintenance, log);
    for (const schema of schemas) {
      await grantSchema(client, owner.role, maintenance.role, schema, []);
    }
    for (const reader of readers) {
      if (reader.acrossTenants) {
        if (await ensureRole(client, reader.credentials, false, log)) {
          created.add(reader.role);
        }
      }
    }
    const s = escapeIdentifier(NEXT_COPIES_SCHEMA);
    await client.query(`create schema ${s}`);
    await client.query(`revoke all on schema ${s} from public`);
    await client.query(
      `grant usage, create on schema ${s} to ${escapeIdentifier(maintenance.role)}`,
    );
    await client.query('commit');
    return definitions;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  }
}

/** The copies, made from `definitions` (mirror name → SELECT) as the maintenance role, which owns them. */
async function makeCrossTenantViews(
  maintenanceUrl: string,
  definitions: ReadonlyMap<string, string>,
  readers: readonly ReaderRole[],
) {
  const maintClient = new Client({
    connectionString: maintenanceUrl,
    application_name: 'migrate:reader-views',
  });
  await maintClient.connect();
  try {
    await maintClient.query('begin');
    await maintClient.query(
      `select pg_advisory_xact_lock(hashtext('nestjs-monorepo:roles'))`,
    );
    const s = escapeIdentifier(NEXT_COPIES_SCHEMA);
    for (const [name, def] of definitions) {
      const v = `${s}.${escapeIdentifier(name)}`;
      await maintClient.query(
        `create view ${v} with (security_barrier = true) as ${def}`,
      );
      await maintClient.query(`revoke all on ${v} from public`);
    }
    for (const reader of readers) {
      const r = escapeIdentifier(reader.role);
      for (const view of reader.views) {
        await maintClient.query(
          `grant select on ${s}.${escapeIdentifier(view.name)} to ${r}`,
        );
      }
    }
    await maintClient.query('commit');
  } catch (error) {
    await maintClient.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    await maintClient.end().catch(() => undefined);
  }
}

async function schemaExists(client: ClientBase, name: string) {
  const { rows } = await client.query<{ ok: number }>(
    'select 1 as ok from pg_namespace where nspname = $1',
    [name],
  );
  return rows.length > 0;
}

/** `url` as another role: the same server and database. */
function withCredentials(url: string, { role, password }: ReaderRole) {
  const next = new URL(url);
  next.username = encodeURIComponent(role);
  next.password = encodeURIComponent(password);
  return next.toString();
}

/** The role, password and database of a postgres:// URL. */
function credentials(url: string, name: string): Credentials {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${name} is not a URL.`);
  }
  if (!parsed.username) {
    throw new Error(`${name} names no role (postgres://role:secret@host/db).`);
  }
  return {
    role: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  };
}

type RoleFlags = {
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolcanlogin: boolean;
};

/** Creates the role when it is missing, or checks its attributes. Returns whether it was created. */
async function ensureRole(
  client: ClientBase,
  role: Credentials,
  bypassRls: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  const name = escapeIdentifier(role.role);
  const { rows } = await client.query<RoleFlags>(
    `select rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolcanlogin
     from pg_roles where rolname = $1`,
    [role.role],
  );
  if (rows.length === 0) {
    try {
      await client.query('savepoint create_role');
      // Only a SCRAM verifier crosses the wire, never the password, so it
      // never reaches the server's statement log.
      await client.query(
        `create role ${name} login nosuperuser ${bypassRls ? 'bypassrls' : 'nobypassrls'} nocreatedb nocreaterole noreplication inherit password ${escapeLiteral(scramSha256Verifier(role.password))}`,
      );
      await client.query('release savepoint create_role');
      return true;
    } catch (error) {
      await client.query('rollback to savepoint create_role');
      const code = (error as { code?: string }).code;
      if (code === DUPLICATE_OBJECT) {
        // Made meanwhile by a bootstrap of another database on the server.
        return ensureRole(client, role, bypassRls, log);
      }
      if (bypassRls && code === INSUFFICIENT_PRIVILEGE) {
        throw new Error(
          `The owner may not create "${role.role}" with BYPASSRLS (only a superuser may, or a role that has it). Create it once as one: CREATE ROLE ${name} LOGIN BYPASSRLS PASSWORD '…'; then migrate again.`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  const flags = rows[0]!;
  const wrong = (
    [
      ['rolsuper', 'NOSUPERUSER'],
      ['rolbypassrls', bypassRls ? 'BYPASSRLS' : 'NOBYPASSRLS'],
      ['rolcreatedb', 'NOCREATEDB'],
      ['rolcreaterole', 'NOCREATEROLE'],
      ['rolreplication', 'NOREPLICATION'],
    ] as const
  )
    .filter(([flag]) =>
      flag === 'rolbypassrls' ? flags[flag] !== bypassRls : flags[flag],
    )
    .map(([, fix]) => fix);
  if (wrong.length > 0) {
    throw new Error(
      `Role "${role.role}" must not serve the app as it is: run \`ALTER ROLE ${name} ${wrong.join(' ')}\` as a superuser, or give it another role.`,
    );
  }
  if (!flags.rolcanlogin) {
    await client.query(`alter role ${name} login`);
    log(`Role "${role.role}" may log in now.`);
  }
  return false;
}

/**
 * The schemas the app's roles use: `public` and the ones the owner made
 * (a store's), never `drizzle` (the migrations' journal), the cross-tenant
 * copies', `partitions` (months.ts), the system's or another role's (a
 * managed PostgreSQL's own).
 */
async function applicationSchemas(client: ClientBase, owner: string) {
  const { rows } = await client.query<{ nspname: string }>(
    `select nspname from pg_namespace
     where (nspname = 'public' or nspowner = $1::regrole)
       and nspname not in ('drizzle', 'information_schema')
       and nspname <> all($2::text[])
       and nspname not like 'pg\\_%'
     order by 1`,
    [
      owner,
      [
        READER_ACROSS_TENANTS_SCHEMA,
        NEXT_COPIES_SCHEMA,
        LAST_COPIES_SCHEMA,
        MONTHS_SCHEMA,
      ],
    ],
  );
  return rows.map((row) => row.nspname);
}

/** CONNECT on the database, when the owner may grant it (PUBLIC has it by default anyway). */
async function grantConnect(
  client: ClientBase,
  role: Credentials,
  log: (line: string) => void,
) {
  try {
    await client.query('savepoint connect_grant');
    await client.query(
      `grant connect on database ${escapeIdentifier(role.database)} to ${escapeIdentifier(role.role)}`,
    );
    await client.query('release savepoint connect_grant');
  } catch (error) {
    if ((error as { code?: string }).code !== INSUFFICIENT_PRIVILEGE) {
      throw error;
    }
    await client.query('rollback to savepoint connect_grant');
    log(
      `The owner may not grant CONNECT on "${role.database}": "${role.role}" connects through PUBLIC's.`,
    );
  }
}

/**
 * Revokes PUBLIC's default TEMP privilege on the database so outside readers
 * cannot create temporary tables or functions. Only the database's owner
 * may: for any other owner role PostgreSQL only warns, and the reader's
 * check (assertFit) says what to run by hand.
 */
async function revokePublicTemp(
  client: ClientBase,
  owner: Credentials,
  log: (line: string) => void,
) {
  try {
    await client.query('savepoint revoke_temp');
    await client.query(
      `revoke temp on database ${escapeIdentifier(owner.database)} from public`,
    );
    await client.query('release savepoint revoke_temp');
  } catch (error) {
    if ((error as { code?: string }).code !== INSUFFICIENT_PRIVILEGE) {
      throw error;
    }
    await client.query('rollback to savepoint revoke_temp');
    log(
      `The owner may not revoke TEMP on "${owner.database}" from PUBLIC: ${publicTempFix(owner)}`,
    );
  }
}

/** What the database's owner runs when the owner role can't revoke PUBLIC's TEMP: the owner role keeps its own, which the tenant wall's check needs (core/tenancy). */
const publicTempFix = ({ role, database }: Credentials) =>
  `as the database's owner or a superuser, run REVOKE TEMP ON DATABASE ${escapeIdentifier(database)} FROM PUBLIC; GRANT TEMP ON DATABASE ${escapeIdentifier(database)} TO ${escapeIdentifier(role)}`;

async function revokeRoleTemp(
  client: ClientBase,
  database: string,
  role: string,
) {
  try {
    await client.query('savepoint revoke_role_temp');
    await client.query(
      `revoke temp on database ${escapeIdentifier(database)} from ${escapeIdentifier(role)}`,
    );
    await client.query('release savepoint revoke_role_temp');
  } catch (error) {
    if ((error as { code?: string }).code !== INSUFFICIENT_PRIVILEGE) {
      throw error;
    }
    await client.query('rollback to savepoint revoke_role_temp');
  }
}

/**
 * Whether the relation `c` is an extension's (PostGIS's, pg_stat_statements'):
 * who may use it is the extension's to say, and on a managed PostgreSQL it
 * isn't the owner's to grant.
 */
const OF_AN_EXTENSION = `exists (select from pg_depend d
  where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')`;

/** The schema's tables and views, and its sequences, as a GRANT lists them (null: none); an extension's left out. */
async function relationsOf(client: ClientBase, schema: string) {
  const { rows } = await client.query<{
    tables: string | null;
    sequences: string | null;
  }>(
    `select string_agg(c.oid::regclass::text, ', ') filter (where c.relkind in ('r', 'p', 'v', 'm', 'f')) as tables,
            string_agg(c.oid::regclass::text, ', ') filter (where c.relkind = 'S') as sequences
     from pg_class c where c.relnamespace = $1::regnamespace and not ${OF_AN_EXTENSION}`,
    [escapeIdentifier(schema)],
  );
  return rows[0]!;
}

/** Usage, DML on every table (respecting withheld columns), every sequence, the same on what the owner creates later; never CREATE. */
async function grantSchema(
  client: ClientBase,
  owner: string,
  role: string,
  schema: string,
  withheld: readonly WithheldColumnRule[],
) {
  const s = escapeIdentifier(schema);
  const r = escapeIdentifier(role);
  const later = `alter default privileges for role ${escapeIdentifier(owner)} in schema ${s}`;
  const { tables, sequences } = await relationsOf(client, schema);
  for (const statement of [
    `grant usage on schema ${s} to ${r}`,
    `revoke create on schema ${s} from ${r}`,
    ...(tables
      ? [`grant select, insert, update, delete on ${tables} to ${r}`]
      : []),
    ...(sequences ? [`grant usage, select on ${sequences} to ${r}`] : []),
    `${later} grant select, insert, update, delete on tables to ${r}`,
    `${later} grant usage, select on sequences to ${r}`,
  ]) {
    await client.query(statement);
  }
  for (const rule of withheld) {
    if (rule.schema !== schema) continue;
    const { rows } = await client.query<{ attname: string }>(
      `select a.attname
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped
       order by a.attnum`,
      [rule.schema, rule.table],
    );
    if (rows.length === 0) continue;
    const all = rows.map((row) => row.attname);
    const missing = rule.columns.filter((col) => !all.includes(col));
    if (missing.length > 0) {
      throw new Error(
        `withholdColumns(): ${rule.schema}.${rule.table} has no column(s) ${missing.join(', ')}.`,
      );
    }
    const denied = new Set(rule.columns);
    const allowed = all.filter((col) => !denied.has(col));
    const target = `${s}.${escapeIdentifier(rule.table)}`;
    for (const privilege of rule.privileges) {
      await client.query(`revoke ${privilege} on ${target} from ${r}`);
      if (allowed.length > 0) {
        const list = allowed.map(escapeIdentifier).join(', ');
        await client.query(`grant ${privilege} (${list}) on ${target} to ${r}`);
      }
    }
  }
}

/** Whether the tables' owner passes every policy, forced or not: a superuser, or an admin with BYPASSRLS. */
async function bypassesWall(client: ClientBase) {
  const { rows } = await client.query<{ bypasses: boolean }>(
    'select rolsuper or rolbypassrls as bypasses from pg_roles where rolname = current_user',
  );
  return rows[0]!.bypasses;
}

/**
 * A reader's grants: SELECT on its `security_barrier` views, and nothing else
 * on the tables and views of the app's schemas, so a view taken out of its
 * declaration (or a grant made by hand) is taken back.
 */
async function grantViews(
  client: ClientBase,
  reader: ReaderRole,
  schemas: string[],
) {
  const r = escapeIdentifier(reader.role);
  for (const schema of schemas) {
    const { tables } = await relationsOf(client, schema);
    if (tables) {
      await client.query(`revoke all on ${tables} from ${r}`);
    }
  }
  if (reader.acrossTenants) {
    const s = escapeIdentifier(READER_ACROSS_TENANTS_SCHEMA);
    if (reader.views.length > 0) {
      await client.query(`grant usage on schema ${s} to ${r}`);
      await client.query(`alter role ${r} set search_path = ${s}, public`);
    } else {
      if (await schemaExists(client, READER_ACROSS_TENANTS_SCHEMA)) {
        await client.query(`revoke usage on schema ${s} from ${r}`);
      }
      await client.query(`alter role ${r} reset search_path`);
    }
    return;
  }
  if (await schemaExists(client, READER_ACROSS_TENANTS_SCHEMA)) {
    await client.query(
      `revoke usage on schema ${escapeIdentifier(READER_ACROSS_TENANTS_SCHEMA)} from ${r}`,
    );
  }
  await client.query(`alter role ${r} reset search_path`);
  for (const view of reader.views) {
    const s = escapeIdentifier(view.schema);
    const v = `${s}.${escapeIdentifier(view.name)}`;
    await client.query(`alter view ${v} set (security_barrier = true)`);
    await client.query(`grant usage on schema ${s} to ${r}`);
    await client.query(`grant select on ${v} to ${r}`);
  }
}

/**
 * The role fits before anything commits. Membership is the escalation the
 * flags don't show: `GRANT owner TO app` gives the app the owner's rights,
 * every row past the wall included, so the role may be a member of nothing.
 */
async function assertFit(
  client: ClientBase,
  role: string,
  schemas: string[],
  {
    writes = true,
    checkCreateSchemas = schemas,
    withheld = [] as readonly WithheldColumnRule[],
    allowedOwnedCrossTenantViews = [] as readonly string[],
    /** The owner, named in the fix when the role may create TEMP tables. */
    forbidTemp = undefined as Credentials | undefined,
    requireBarrierViews = [] as readonly { schema: string; name: string }[],
  } = {},
) {
  const problems: string[] = [];
  const { rows: memberships } = await client.query<{ rolname: string }>(
    `select r.rolname from pg_auth_members m join pg_roles r on r.oid = m.roleid
     where m.member = $1::regrole order by 1`,
    [role],
  );
  if (memberships.length > 0) {
    problems.push(
      `is a member of ${memberships.map((row) => `"${row.rolname}"`).join(', ')}: run ${memberships
        .map(
          (row) =>
            `REVOKE ${escapeIdentifier(row.rolname)} FROM ${escapeIdentifier(role)}`,
        )
        .join('; ')}`,
    );
  }
  const { rows: owned } = await client.query<{ what: string; count: string }>(
    `select 'relation' as what, count(*)::text from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where c.relowner = $1::regrole
         and not (n.nspname = $2 and c.relkind = 'v' and c.relname = any($3::text[]))
         and n.nspname <> $4
     union all select 'schema', count(*)::text from pg_namespace where nspowner = $1::regrole
     union all select 'database', count(*)::text from pg_database where datdba = $1::regrole`,
    [
      role,
      READER_ACROSS_TENANTS_SCHEMA,
      [...allowedOwnedCrossTenantViews],
      // Dropped once this commits.
      LAST_COPIES_SCHEMA,
    ],
  );
  for (const row of owned) {
    if (row.count !== '0') {
      problems.push(`owns ${row.count} ${row.what}(s)`);
    }
  }
  // CREATE can come through PUBLIC too (a database made on PostgreSQL 14
  // or older grants it on `public`), which no REVOKE from the role undoes.
  const { rows: creates } = await client.query<{ nspname: string }>(
    `select nspname from pg_namespace
     where (nspname = any($2::text[]) or nspname = 'public') and has_schema_privilege($1, oid, 'CREATE')`,
    [role, checkCreateSchemas],
  );
  for (const row of creates) {
    problems.push(
      `may CREATE in schema "${row.nspname}" (REVOKE CREATE ON SCHEMA ${escapeIdentifier(row.nspname)} FROM PUBLIC)`,
    );
  }
  const { rows: database } = await client.query<{
    create: boolean;
    temp: boolean;
  }>(
    `select has_database_privilege($1, current_database(), 'CREATE') as create,
            has_database_privilege($1, current_database(), 'TEMP') as temp`,
    [role],
  );
  if (database[0]?.create) {
    problems.push('may CREATE schemas in the database');
  }
  if (forbidTemp && database[0]?.temp) {
    problems.push(
      `may create TEMP tables in the database (${publicTempFix(forbidTemp)})`,
    );
  }
  for (const view of requireBarrierViews) {
    const { rows: barrier } = await client.query<{ barrier: boolean }>(
      `select coalesce('security_barrier=true' = any(c.reloptions), false) as barrier
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and c.relkind = 'v'`,
      [view.schema, view.name],
    );
    if (!barrier[0]?.barrier) {
      problems.push(
        `view "${view.schema}.${view.name}" lacks security_barrier = true`,
      );
    }
  }
  // A reader uses its views alone (grantViews()).
  if (writes) {
    problems.push(...(await unusable(client, role, schemas, withheld)));
  }
  if (problems.length > 0) {
    throw new Error(
      `Role "${role}" is not fit for the app: ${problems.join('; ')}. Nothing was changed.`,
    );
  }
}

/** The tables and sequences of the app's schemas the role can't use, accounting for withheld columns; not an extension's. */
async function unusable(
  client: ClientBase,
  role: string,
  schemas: string[],
  withheld: readonly WithheldColumnRule[],
) {
  const withheldNames = withheld.map((rule) => `${rule.schema}.${rule.table}`);
  // One privilege per call: with a list, has_table_privilege is true when ANY is held.
  const { rows } = await client.query<{ name: string }>(
    `select n.nspname || '.' || c.relname as name
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = any($2::text[])
       and not ((n.nspname || '.' || c.relname) = any($3::text[]))
       and not ${OF_AN_EXTENSION}
       and ((c.relkind in ('r', 'p', 'v', 'm')
             and not (has_table_privilege($1, c.oid, 'SELECT')
                      and has_table_privilege($1, c.oid, 'INSERT')
                      and has_table_privilege($1, c.oid, 'UPDATE')
                      and has_table_privilege($1, c.oid, 'DELETE')))
         or (c.relkind = 'S' and not has_sequence_privilege($1, c.oid, 'USAGE')))
     order by 1`,
    [role, schemas, withheldNames],
  );
  const issues =
    rows.length > 0
      ? [`can't use ${rows.map((row) => row.name).join(', ')}`]
      : [];

  for (const rule of withheld) {
    if (!schemas.includes(rule.schema)) continue;
    const { rows: cols } = await client.query<{
      attname: string;
      can_select: boolean;
      can_update: boolean;
      can_insert: boolean;
      can_delete: boolean;
    }>(
      `select a.attname,
              has_column_privilege($1, c.oid, a.attnum, 'SELECT') as can_select,
              has_column_privilege($1, c.oid, a.attnum, 'UPDATE') as can_update,
              has_table_privilege($1, c.oid, 'INSERT') as can_insert,
              has_table_privilege($1, c.oid, 'DELETE') as can_delete
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $2 and c.relname = $3 and a.attnum > 0 and not a.attisdropped`,
      [role, rule.schema, rule.table],
    );
    if (cols.length === 0) continue;
    const denied = new Set(rule.columns);
    const denySelect = rule.privileges.includes('select');
    const denyUpdate = rule.privileges.includes('update');
    for (const col of cols) {
      const label = `${rule.schema}.${rule.table}.${col.attname}`;
      if (!col.can_insert || !col.can_delete) {
        issues.push(`can't insert/delete on ${rule.schema}.${rule.table}`);
        break;
      }
      if (denied.has(col.attname)) {
        if (denySelect && col.can_select) {
          issues.push(`still holds SELECT on withheld column ${label}`);
        }
        if (denyUpdate && col.can_update) {
          issues.push(`still holds UPDATE on withheld column ${label}`);
        }
      } else {
        if (!col.can_select) {
          issues.push(`can't SELECT ${label}`);
        }
        if (!col.can_update) {
          issues.push(`can't UPDATE ${label}`);
        }
      }
    }
  }
  return issues;
}

export type ConnectResult = 'ok' | 'invalid_password' | 'hba_rejected';

/** Classifies a node-postgres connection error for `ensurePassword()`. */
export function classifyConnectError(
  error: unknown,
): ConnectResult | undefined {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === INVALID_PASSWORD) return 'invalid_password';
  if (code === INVALID_AUTH_SPEC) return 'hba_rejected';
  return undefined;
}

/** Connects as the role once; a password that fails is set from its URL (a rotated one) and tried again. */
async function ensurePassword(
  owner: ClientBase,
  role: Credentials,
  url: string,
  created: boolean,
  {
    tolerateHba = false,
    log = () => {},
    probe = canConnect,
  }: {
    tolerateHba?: boolean;
    log?: (line: string) => void;
    probe?: (url: string) => Promise<ConnectResult>;
  } = {},
) {
  const first = await probe(url);
  if (first === 'ok') {
    return false;
  }
  if (first === 'hba_rejected') {
    if (!tolerateHba) {
      throw new Error(
        `Role "${role.role}" was refused by pg_hba.conf from this host: check pg_hba.conf and the URL.`,
      );
    }
    if (!created) {
      await owner.query(
        `alter role ${escapeIdentifier(role.role)} password ${escapeLiteral(scramSha256Verifier(role.password))}`,
      );
    }
    log(
      `Role "${role.role}" login check skipped: pg_hba.conf refuses this host.`,
    );
    return !created;
  }
  if (created) {
    throw new Error(
      `Role "${role.role}" can't connect with its URL's password: check pg_hba.conf (scram-sha-256) and the URL.`,
    );
  }
  await owner.query(
    `alter role ${escapeIdentifier(role.role)} password ${escapeLiteral(scramSha256Verifier(role.password))}`,
  );
  const second = await probe(url);
  if (second === 'ok') {
    return true;
  }
  if (second === 'hba_rejected' && tolerateHba) {
    log(
      `Role "${role.role}" login check skipped: pg_hba.conf refuses this host.`,
    );
    return true;
  }
  throw new Error(
    `Role "${role.role}" can't connect with its URL's password even after setting it: check pg_hba.conf (scram-sha-256) and the URL.`,
  );
}

/** @internal Exported for unit tests of pg_hba.conf handling. */
export const verifyRolePassword = ensurePassword;

async function canConnect(url: string): Promise<ConnectResult> {
  const client = new Client({
    connectionString: url,
    application_name: 'migrate:roles',
  });
  try {
    await client.connect();
    return 'ok';
  } catch (error) {
    const classified = classifyConnectError(error);
    if (classified) {
      return classified;
    }
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * A SCRAM-SHA-256 verifier for `password` (RFC 7677: 4096 iterations, a
 * random salt), the form `CREATE ROLE … PASSWORD` stores, computed here
 * so the password never goes to the server. PostgreSQL applies SASLprep
 * first, which changes only non-ASCII characters: keep passwords ASCII.
 */
export function scramSha256Verifier(password: string, salt = randomBytes(16)) {
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}
