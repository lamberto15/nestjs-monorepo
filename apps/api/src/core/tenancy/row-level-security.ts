import { getTableName, sql, type SQL } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import {
  type AnyPgColumn,
  getTableConfig,
  PgDialect,
  pgPolicy,
  type PgPolicy,
  pgTable,
  uuid,
} from 'drizzle-orm/pg-core';
import pg, { type ClientBase, escapeIdentifier } from 'pg';
import {
  assertTenantId,
  currentTenantScope,
  inRequest,
  type TenantScope,
  TenantScopeMissingError,
} from './tenant-scope.js';
import { connectionError } from '../database/database-errors.js';
import type { TenantIsolation, TenantRows } from './tenant-isolation.js';
import { tenants } from './tenancy.tables.js';
import { ensureSearch, searchFunction, searchPolicy } from './tenant-search.js';
import { TenantShare } from './tenant-share.js';

/** The transaction-local setting the policies read. */
const SETTING = 'app.tenant_id';

/**
 * The setting of work that never entered a scope, with
 * UNSCOPED_TENANT_READS=fail: not a UUID, so the policies' cast raises
 * (22P02, naming it) on the first row of a tenant table they check, and
 * the pool answers TenantScopeMissingError. A global table checks no
 * tenant and is read as before.
 */
const UNSCOPED = 'tenant_required';

/** Work outside every scope and every request: a job or a listener that never entered its tenant. */
const unscoped = () => !currentTenantScope() && !inRequest();

/** The policies' refusal of UNSCOPED, as the error a missing tenant gives. */
function unscopedError(error: unknown) {
  const { code, message } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  return code === '22P02' &&
    typeof message === 'string' &&
    message.includes(`"${UNSCOPED}"`)
    ? new TenantScopeMissingError(
        'A tenant table was read outside every tenant scope (UNSCOPED_TENANT_READS=fail): run the work in its tenant (Tenancy.run(), a job queued with its tenant), or in Tenancy.run(null, …) to read no tenant on purpose.',
        { cause: error },
      )
    : error;
}

/**
 * The scope's tenant, null when unset or empty. Not in a `select` of its
 * own (an InitPlan): that hides the tenant from the planner, which then
 * takes each for an average one, and in a big tenant reads all its rows to
 * find one person's.
 */
const CURRENT_TENANT = `(nullif(current_setting('${SETTING}', true), '')::uuid)`;
const currentTenant = sql.raw(CURRENT_TENANT);

/**
 * The four policies of a tenant table: its rows are read and written in
 * their own tenant alone (an update may not move a row to another: its
 * WITH CHECK reads the same setting). An unset or empty setting matches no
 * row, so a connection without a tenant reads and writes nothing. No bypass
 * clause: cross-tenant work runs as the maintenance role (BYPASSRLS).
 */
function tenantPolicies(
  table: string,
  tenantId: AnyPgColumn,
  rows: TenantRows = 'tenant',
): PgPolicy[] {
  if (rows === 'global') {
    // A global table naming a tenant: no wall, declared as such so the
    // check at migrate tells it from a tenant table missing its own.
    return [
      pgPolicy(`${table}_global`, {
        for: 'all',
        using: sql`true`,
        withCheck: sql`true`,
      }),
    ];
  }
  // Rows of no tenant ('tenant-or-none'): read and written only where the
  // context has no tenant either, so no tenant sees an account's own rows.
  const own =
    rows === 'tenant'
      ? sql`(${tenantId} = ${currentTenant})`
      : sql`((${tenantId} = ${currentTenant}) or (${tenantId} is null and ${currentTenant} is null))`;
  return [
    pgPolicy(`${table}_tenant_select`, { for: 'select', using: own }),
    pgPolicy(`${table}_tenant_insert`, { for: 'insert', withCheck: own }),
    pgPolicy(`${table}_tenant_update`, {
      for: 'update',
      using: own,
      withCheck: own,
    }),
    pgPolicy(`${table}_tenant_delete`, { for: 'delete', using: own }),
  ];
}

/**
 * The statement that binds a transaction to a scope: `set_config(…, true)`
 * is SET LOCAL, gone at commit or rollback, so it never stays on a pooled
 * connection. A literal, so it rides in `begin`'s round trip; only a checked
 * UUID (TenantScope) ever goes in it. Every transaction gets it, an empty
 * value without a tenant, so none can inherit another's. A read-only scope
 * first makes the transaction `READ ONLY`: PostgreSQL then refuses every
 * write (25006), and the setting's query that follows means it can't be
 * made read-write again. A tenant's transaction also turns read only when
 * its tenant is frozen (`tenants.frozen_at`, a move in progress): decided
 * by the database in the same round trip, so every request, job and worker
 * of every instance stops writing the moment the tenant is frozen, with no
 * cache to go stale. Turning read only after the setting is allowed;
 * turning back is not. One that `begin`s read only has nothing to check.
 */
export function bindingStatement(
  scope: TenantScope | undefined,
  failUnscoped = false,
  readOnly = false,
) {
  const tenantId = scope?.tenantId ? assertTenantId(scope.tenantId) : '';
  const value = !tenantId && failUnscoped && unscoped() ? UNSCOPED : tenantId;
  const bind = `select set_config('${SETTING}', '${value}', true)`;
  return `${scope?.readOnly ? 'set transaction read only; ' : ''}${bind}${
    tenantId && !scope?.readOnly && !readOnly
      ? `; ${frozenCheck(tenantId)}`
      : ''
  }`;
}

/**
 * The frozen tenant's transaction made read only. Raw: it rides in the
 * `begin` of the pool, below the query builder; the names come from the
 * table's declaration and the id is a checked UUID.
 */
const frozenCheck = (tenantId: string) =>
  `select set_config('transaction_read_only', 'on', true) from ${escapeIdentifier(
    getTableName(tenants),
  )} where ${escapeIdentifier(tenants.id.name)} = '${tenantId}' and ${escapeIdentifier(
    tenants.frozenAt.name,
  )} is not null`;

const BEGIN = /^\s*(?:begin|start\s+transaction)\b/i;
const READ_ONLY = /\bread\s+only\b/i;
/**
 * A plain read: a `select` (a data-modifying CTE starts with `with`, so it
 * is not one), and not a locking one (`for update`, `for share`), which a
 * read-only transaction refuses.
 */
const READ =
  /^\s*select\b(?![\s\S]*\bfor\s+(?:no\s+key\s+)?(?:update|share|key\s+share)\b)/i;
const logger = new Logger('RowLevelSecurity');

const textOf = (config: unknown) => {
  const text =
    typeof config === 'string'
      ? config
      : (config as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : '';
};
const ONE_STATEMENT = /^[^;]*;?\s*$/;

type QueryArgs = [config: unknown, values?: unknown, callback?: unknown];
type Connected = (
  error: Error | undefined,
  client: pg.PoolClient | undefined,
  release: pg.PoolClient['release'],
) => void;

function fail(error: Error, values: unknown, callback: unknown) {
  const done = [values, callback].find((arg) => typeof arg === 'function');
  if (done) {
    queueMicrotask(() => (done as (error: Error) => void)(error));
    return undefined;
  }
  return Promise.reject(error);
}

/**
 * Wraps a new connection's query(): a `begin` is sent with the binding of
 * the current scope, in the same round trip (a statement without
 * parameters goes by the simple protocol, which takes several). In a
 * read-only scope, a statement outside a transaction is refused: only a
 * transaction can be made read only.
 */
function bindTransactions(client: pg.PoolClient, failUnscoped: boolean) {
  const send = client.query.bind(client) as (...args: QueryArgs) => unknown;
  const query = failUnscoped
    ? (...args: QueryArgs) => {
        const result = send(...args);
        return result instanceof Promise
          ? result.catch((error: unknown) => {
              throw unscopedError(error);
            })
          : result;
      }
    : send;
  // A `begin` on its way: what is sent after it is in its transaction, which
  // the client's status says only once the `begin` has answered.
  let beginning = false;
  (client as { query: unknown }).query = (...args: QueryArgs) => {
    const [config, values, callback] = args;
    const text =
      typeof config === 'string'
        ? config
        : (config as { text?: unknown } | null)?.text;
    if (typeof text !== 'string' || !BEGIN.test(text)) {
      if (
        currentTenantScope()?.readOnly &&
        !beginning &&
        client.getTransactionStatus() === 'I'
      ) {
        return fail(
          new Error(
            'A read-only scope runs every statement in a read-only transaction: begin one first.',
          ),
          values,
          callback,
        );
      }
      return query(...args);
    }
    if (
      !ONE_STATEMENT.test(text) ||
      (Array.isArray(values) && values.length > 0)
    ) {
      return fail(
        new Error(
          'A transaction must begin with a statement of its own (tenancy binds it to its tenant).',
        ),
        values,
        callback,
      );
    }
    const bound = `${text.replace(/;\s*$/, '')}; ${bindingStatement(currentTenantScope(), failUnscoped, READ_ONLY.test(text))}`;
    const begun = query(
      typeof config === 'string'
        ? bound
        : { ...(config as object), text: bound },
      values,
      callback,
    );
    if (begun instanceof Promise) {
      beginning = true;
      const answered = () => {
        beginning = false;
      };
      begun.then(answered, answered);
    }
    return begun;
  };
}

/**
 * One use of a pooled connection, its holder's alone: once given back it
 * refuses every query. The pool gives each holder the same object, so work
 * that nobody waited for would run in the connection's next use, another
 * request's transaction and tenant.
 */
function checkout(client: pg.PoolClient, ended?: () => void): pg.PoolClient {
  // The pool makes one for each use.
  const release = client.release.bind(client);
  let released = false;
  const use = Object.create(client) as pg.PoolClient;
  (use as { query: unknown }).query = (...args: QueryArgs) =>
    released
      ? fail(
          new Error(
            'This work was not waited for: its connection was already given back, so the query is refused. Await it inside its transaction, or start it once that has committed (afterCommit()).',
          ),
          args[1],
          args[2],
        )
      : (client.query as (...a: QueryArgs) => unknown)(...args);
  use.release = (error) => {
    released = true;
    release(error); // refuses a second time
    ended?.();
  };
  // Everything else is the connection's own, called on it (an event emitter keeps its listeners on `this`).
  return new Proxy(use, {
    get(own, key) {
      if (Object.hasOwn(own, key)) return Reflect.get(own, key);
      const value: unknown = Reflect.get(client, key);
      return typeof value === 'function' ? value.bind(client) : value;
    },
  });
}

const insideTransaction = (client: pg.PoolClient) => {
  const status = client.getTransactionStatus();
  return status === 'T' || status === 'E';
};

/**
 * Custom, not a package's: neither node-postgres, Drizzle nor
 * @nestjs-cls/transactional has a per-transaction hook for a setting, and
 * every query must carry the scope of its context: a transaction's (the
 * transaction host's, or a `db.transaction()`), and one outside any
 * (`@InjectDrizzle()`, `@InjectTransaction()` outside `@Transactional()`).
 *
 * - **Every transaction begins bound** to its context's scope
 *   (bindingStatement()), so the binding ends with it.
 * - **A query outside a transaction, in a tenant's scope, gets one of its
 *   own**: `begin` (bound), the query, `commit`. Without a tenant it goes
 *   straight through, unbound: a tenant table shows no row and takes no write.
 *   A read-only scope always gets one, so a global table's write is refused too.
 * - **A connection given back inside a transaction is closed**, never
 *   reused: its binding would carry over into the next use. Whoever still
 *   holds one that was given back is refused (checkout()).
 * - **Cross-tenant scope goes to the maintenance role's pool** (BYPASSRLS),
 *   and is refused without one: no setting of the app role opens every tenant.
 * - **A tenant holds its share of the connections**, where there is one
 *   (tenant-share.ts).
 */
class TenantPool extends pg.Pool {
  constructor(
    config: pg.PoolConfig,
    private readonly acrossTenants?: pg.Pool,
    private readonly failUnscoped = false,
    private readonly share?: TenantShare,
  ) {
    super({ ...config, pipeline: true });
    this.on('connect', (client) => bindTransactions(client, failUnscoped));
    this.on('release', (_error, client) => {
      if (insideTransaction(client)) {
        void client.end();
      }
    });
    // A dropped idle connection is the pool's to replace, not a crash.
    this.acrossTenants?.on('error', () => undefined);
  }

  override connect(...args: unknown[]): never {
    const scope = currentTenantScope();
    const pool = scope?.acrossTenants ? this.maintenance() : undefined;
    const connect = (
      pool ? pool.connect.bind(pool) : super.connect.bind(this)
    ) as (done?: Connected) => Promise<pg.PoolClient>;
    const done = args[0] as Connected | undefined;
    if (!done && scope?.tenantId && this.share) {
      return this.connectInShare(this.share, scope.tenantId, connect) as never;
    }
    return (
      done
        ? connect((error, client, release) => {
            const use = client && checkout(client);
            done(error, use, use ? (broken) => use.release(broken) : release);
          })
        : connect().then(checkout, (error: unknown) => {
            throw connectionError(error);
          })
    ) as never;
  }

  override query(...args: unknown[]): never {
    const [config, values, callback] = args as QueryArgs;
    const scope = currentTenantScope();
    if (scope?.acrossTenants) {
      return (this.maintenance().query as (...a: unknown[]) => never)(...args);
    }
    if (
      scope?.readOnly &&
      (typeof values === 'function' || typeof callback === 'function')
    ) {
      return fail(
        new Error('A read-only scope takes no callback query.'),
        values,
        callback,
      ) as never;
    }
    if (
      (!scope?.tenantId &&
        !scope?.readOnly &&
        !(this.failUnscoped && unscoped())) ||
      typeof values === 'function' ||
      typeof callback === 'function'
    ) {
      // No tenant (or the callback form, which Drizzle never uses): unbound.
      return (super.query as (...a: unknown[]) => never)(...args);
    }
    return this.inTransaction(config, values) as never;
  }

  override async end() {
    await Promise.all([super.end(), this.acrossTenants?.end()]);
  }

  private async connectInShare(
    share: TenantShare,
    tenantId: string,
    connect: () => Promise<pg.PoolClient>,
  ) {
    const end = await share.take(tenantId);
    try {
      return checkout(await connect(), end);
    } catch (error) {
      end();
      throw connectionError(error);
    }
  }

  /**
   * The query in a transaction of its own, sent in one write with its
   * `begin` and `commit` (the pool's `pipeline`): one round trip, not three.
   * A refused query makes its `commit` a rollback.
   */
  private async inTransaction(config: unknown, values: unknown) {
    const client = await (this.connect() as unknown as Promise<pg.PoolClient>);
    // A read's transaction is read only: a `select` that would write (a
    // function, nextval()) fails here, before its rows are answered.
    const read = READ.test(textOf(config));
    const { stream } = client.connection;
    stream.cork();
    const begun = client.query(read ? 'begin read only' : 'begin');
    const answered = (async () =>
      client.query(config as string, values as []))();
    const ended = client.query('commit');
    stream.uncork();
    // Given back once it ended; closed if that failed.
    const released = ended.then(
      () => client.release(),
      (error: Error) => {
        client.release(error);
        throw error;
      },
    );
    if (!read) {
      const [, result] = await Promise.all([begun, answered, released]);
      return result;
    }
    // A read-only transaction has nothing to commit: its rows are final once
    // they came back.
    released.catch((error: Error) => {
      logger.warn(`A read's commit failed: ${error.message}`);
    });
    const [, result] = await Promise.all([begun, answered]);
    return result;
  }

  private maintenance() {
    if (!this.acrossTenants) {
      throw new Error(
        'Work across every tenant needs the maintenance role, and this process has none: set DATABASE_MAINTENANCE_URL (core/tenancy/README.md).',
      );
    }
    return this.acrossTenants;
  }
}

/**
 * The runtime role must be bound by the policies: a superuser or a role
 * with BYPASSRLS reads every tenant whatever the setting. Refused at start.
 */
async function assertBoundByPolicies(pool: pg.Pool) {
  const { rows } = await pool.query<{
    role: string;
    superuser: boolean;
    bypass: boolean;
  }>(
    'select rolname as role, rolsuper as superuser, rolbypassrls as bypass from pg_roles where rolname = current_user',
  );
  const role = rows[0];
  if (!role || role.superuser || role.bypass) {
    throw new Error(
      `DATABASE_URL connects as "${role?.role}", a ${role?.superuser ? 'superuser' : 'role with BYPASSRLS'}: row-level security wouldn't bind it. Give the app a role of its own (core/database/README.md, "Roles").`,
    );
  }
}

/** A policy as PostgreSQL holds it, its expressions deparsed. */
type LivePolicy = {
  name: string;
  command: string;
  permissive: boolean;
  roles: string[];
  using: string | null;
  withCheck: string | null;
};

/** Every policy of the tables in `namespace` (an SQL expression), by table and name. */
async function policiesIn(client: ClientBase, namespace: string) {
  const { rows } = await client.query<LivePolicy & { table: string }>(
    `select c.relname as table, p.polname as name, p.polcmd as command, p.polpermissive as permissive,
            array(select case when r = 0 then 'public' else pg_get_userbyid(r)::text end
                  from unnest(p.polroles) r order by 1) as roles,
            pg_get_expr(p.polqual, p.polrelid) as using,
            pg_get_expr(p.polwithcheck, p.polrelid) as "withCheck"
     from pg_policy p join pg_class c on c.oid = p.polrelid
     where c.relnamespace = ${namespace}
     order by 1, 2`,
  );
  const byTable = new Map<string, Map<string, LivePolicy>>();
  for (const { table, ...policy } of rows) {
    const policies = byTable.get(table) ?? new Map<string, LivePolicy>();
    policies.set(policy.name, policy);
    byTable.set(table, policies);
  }
  return byTable;
}

/**
 * The policies every tenant table should have, as PostgreSQL normalizes
 * them: created on empty temporary copies of the tables (same names, so
 * the column references deparse the same), read back, rolled back.
 * Formatting can't fail the comparison; a different expression can.
 */
async function expectedPolicies(
  client: ClientBase,
  tables: { name: string; rows: TenantRows }[],
) {
  const dialect = new PgDialect();
  const render = (expression: SQL | undefined) =>
    expression && dialect.sqlToQuery(expression).sql;
  await client.query('savepoint tenant_wall_probe');
  try {
    for (const { name: table, rows } of tables) {
      const name = escapeIdentifier(table);
      await client.query(
        `create temporary table pg_temp.${name} (like public.${name})`,
      );
      const declared = getTableConfig(
        pgTable(table, { tenantId: uuid('tenant_id') }, (t) =>
          tenantPolicies(table, t.tenantId, rows),
        ),
      ).policies;
      for (const policy of declared) {
        const using = render(policy.using);
        const withCheck = render(policy.withCheck);
        await client.query(
          `create policy ${escapeIdentifier(policy.name)} on pg_temp.${name}
             as permissive for ${policy.for} to public
             ${using ? `using (${using})` : ''}
             ${withCheck ? `with check (${withCheck})` : ''}`,
        );
      }
    }
    return await policiesIn(client, 'pg_my_temp_schema()');
  } finally {
    await client.query('rollback to savepoint tenant_wall_probe');
  }
}

const POLICY_PARTS = [
  'command',
  'permissive',
  'roles',
  'using',
  'withCheck',
] as const;

/**
 * Every table with a `tenant_id` has row-level security enabled and
 * forced, and exactly the policies its declaration gives, with no other
 * permissive policy: a table declared without tenantTable() or
 * globalTable(), or a policy edited by hand (`ALTER POLICY … USING
 * (true)`), stops the migration. Which declaration a table has is read
 * from the database: a `<table>_global` policy is globalTable()'s, a
 * `tenant_id` that may be null is tenantTable()'s `nullRows`, any other
 * is a tenant table's. One more is allowed: a searched table's, for the word
 * searches' role alone (tenant-search.ts). Custom: drizzle-kit compares
 * policies with its snapshot, not with the database.
 */
async function assertWall(
  client: ClientBase,
  search: Awaited<ReturnType<typeof ensureSearch>>,
) {
  const { rows } = await client.query<{
    name: string;
    enabled: boolean;
    forced: boolean;
    required: boolean;
  }>(
    `select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
            a.attnotnull as required
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
     where n.nspname = 'public' and c.relkind in ('r', 'p')
     order by 1`,
  );
  if (rows.length === 0) {
    return;
  }
  const live = await policiesIn(client, `'public'::regnamespace`);
  const wanted = await expectedPolicies(
    client,
    rows.map((row) => ({
      name: row.name,
      rows: live.get(row.name)?.has(`${row.name}_global`)
        ? ('global' as const)
        : row.required
          ? ('tenant' as const)
          : ('tenant-or-none' as const),
    })),
  );
  const searches = (table: string, policy: LivePolicy) =>
    policy.name === searchPolicy(table) &&
    policy.command === 'r' &&
    policy.roles.join() === search.role &&
    search.tables.has(table);
  const problems = rows.flatMap((row) => {
    const found = live.get(row.name) ?? new Map<string, LivePolicy>();
    const want = wanted.get(row.name) ?? new Map<string, LivePolicy>();
    const wrong = [
      !row.enabled && 'row-level security off',
      !row.forced && 'not forced',
      ...[...want.values()].flatMap((policy) => {
        const actual = found.get(policy.name);
        if (!actual) {
          return [`missing policy ${policy.name}`];
        }
        const differs = POLICY_PARTS.filter(
          (part) =>
            JSON.stringify(actual[part]) !== JSON.stringify(policy[part]),
        );
        return differs.length
          ? [`policy ${policy.name} differs (${differs.join(', ')})`]
          : [];
      }),
      ...[...found.values()]
        .filter(
          (policy) =>
            policy.permissive &&
            !want.has(policy.name) &&
            !searches(row.name, policy),
        )
        .map((policy) => `unexpected permissive policy ${policy.name}`),
    ].filter(Boolean);
    return wrong.length ? [`${row.name} (${wrong.join(', ')})`] : [];
  });
  if (problems.length > 0) {
    throw new Error(
      `Tenant tables without their wall: ${problems.join('; ')}. Declare them with tenantTable() (or globalTable()) and change them only there (pnpm db:generate), never by hand (core/tenancy/README.md).`,
    );
  }
}

/**
 * PostgreSQL's statistics have a tenant's rows soon after it brings many.
 * It takes a tenant it has not seen for one of no rows, and then finds one
 * row by its id by reading every row of the tenant (60,000 for one lead, in
 * a load test). By default it looks again once a tenth of the table has
 * changed: in a table of millions, not for months. A table with a setting
 * of its own keeps it.
 */
async function analyzeOften(owner: ClientBase, log: (line: string) => void) {
  const { rows } = await owner.query<{ name: string }>(
    `select c.oid::regclass::text as name from pg_class c
     join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
     where c.relkind = 'r' and c.relowner = current_user::regrole
       and not exists (select from unnest(c.reloptions) o where o like 'autovacuum_analyze_%')
     order by 1`,
  );
  for (const { name } of rows) {
    await owner.query(
      `alter table ${name} set (autovacuum_analyze_threshold = 500, autovacuum_analyze_scale_factor = 0.001)`,
    );
  }
  if (rows.length) log(`Statistics kept fresh on ${rows.length} tables.`);
}

/** Row-level security: the isolation of this app (tenant-isolation.ts). */
export const rowLevelSecurity: TenantIsolation = {
  tableWall: tenantPolicies,

  async connect({
    app,
    acrossTenants,
    unscopedReads = 'empty',
    tenantConnections,
  }) {
    const pool = new TenantPool(
      app,
      acrossTenants && new pg.Pool(acrossTenants),
      unscopedReads === 'fail',
      tenantConnections
        ? new TenantShare(tenantConnections, app.connectionTimeoutMillis)
        : undefined,
    );
    try {
      await assertBoundByPolicies(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
    return pool;
  },

  matching: searchFunction,

  async secure(owner, { app, log }) {
    // drizzle-kit emits ENABLE ROW LEVEL SECURITY with the policies, never
    // FORCE, without which the tables' owner would pass them.
    const { rows } = await owner.query<{ name: string }>(
      `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity and not c.relforcerowsecurity
       order by 1`,
    );
    for (const { name } of rows) {
      await owner.query(
        `alter table public.${escapeIdentifier(name)} force row level security`,
      );
      log(`Row-level security forced on ${name}.`);
    }
    const search = await ensureSearch(owner, { app, tenant: CURRENT_TENANT });
    await assertWall(owner, search);
    await analyzeOften(owner, log);
  },

  // A tenant is a row of `tenants`: its rows need no storage of their own.
  provision: () => Promise.resolve(),
};
