import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  importsOf,
  isTest,
  levelOf,
  moduleGraph,
  moduleOf,
  sources,
} from '../test/module-graph.js';

/**
 * The dependency rule (root AGENTS.md, rule 4), checked on the imports
 * themselves (test/module-graph.ts): `core` ← `iam` ← `modules` ←
 * `features`, and among the modules of one level no cycle. `core` is one
 * unit, always there together (its database and tenancy parts know each
 * other), so cycles are looked for above it. Tests are left out: a test may
 * boot what it needs.
 */
const edges = moduleGraph(import.meta.dirname);

describe('the module graph', () => {
  it('never imports a higher level', () => {
    const upward = [...edges].flatMap(([from, targets]) =>
      [...targets]
        .filter((to) => levelOf(to) > levelOf(from))
        .map((to) => `${from} -> ${to}`),
    );
    expect(upward).toEqual([]);
  });

  it('has no cycle', () => {
    const cycles: string[] = [];
    const done = new Set<string>();
    const walk = (module: string, path: string[]) => {
      const at = path.indexOf(module);
      if (at >= 0) {
        cycles.push([...path.slice(at), module].join(' -> '));
        return;
      }
      if (done.has(module)) return;
      for (const next of edges.get(module) ?? []) {
        if (levelOf(next) > 0) walk(next, [...path, module]);
      }
      done.add(module);
    };
    for (const module of edges.keys()) walk(module, []);
    expect(cycles).toEqual([]);
  });

  it('lets main.ts name no module above core', () => {
    // What a module sets on the app goes through core's appSetups, so it
    // can be removed with no edit of main.ts.
    const src = import.meta.dirname;
    const named = importsOf(join(src, 'main.ts'))
      .map((file) => moduleOf(src, file))
      .filter((module) => module && levelOf(module) > 0);
    expect(named).toEqual([]);
  });
});

/**
 * The layers (root AGENTS.md, rule 7): queries live in repositories.
 *
 * - No controller imports Drizzle or a `*.tables.ts`.
 * - In every module, nothing but a repository, a table file or the module's
 *   wiring imports `drizzle-orm` or `@nestjs/drizzle`: services, jobs and
 *   handlers ask a repository. Files whose name says they hold SQL by design
 *   may too (QUERY_FILES). Any other file that must keep a query (a helper
 *   other repositories build on) says why in MAY_QUERY; the records engine
 *   and tenant move are QUERY_ENGINES.
 */
/** Folders whose queries are the engine itself, not a module's own. */
const QUERY_ENGINES: Record<string, string> = {
  'modules/records':
    "the records engine: RecordStore is every record feature's repository",
  'modules/tenant-move':
    'a table-agnostic export and import: each query runs on a table chosen at runtime, beside its metadata reads',
};

/**
 * Files that hold SQL by what they are, recognized by name so a module of
 * one's own adds no line here (root AGENTS.md, rule 3): a repository, a
 * tables file, the module's wiring; a list's declaration (`*.list.ts`,
 * `*.lists.ts`: its filters, sorts and subqueries are SQL over its table, as
 * the list helpers take them); a package's store (`*.store.ts`,
 * `*.stores.ts`) or its tables declared as a tables file declares its own
 * (`*-store.view.ts`); column builders (`*.columns.ts`).
 */
const QUERY_FILES =
  /\.(repository|tables|module|lists?|stores?|columns)\.ts$|-store\.view\.ts$/;

const MAY_QUERY: Record<string, string> = {
  // core: the data layer and the helpers every repository builds on.
  'core/tenancy/row-level-security.ts':
    "the isolation strategy: the tenant wall's policies, pool and provisioning",
  'core/tenancy/tenant-tables.ts': 'the table builders of every tables file',
  'core/tenancy/tenant-isolation.ts':
    "the isolation seam's interface (Drizzle types only)",
  'core/tenancy/table-paging.ts':
    'a key-paging helper over any table, for tenant export and move',
  'core/tenancy/tenant-search.ts':
    "the call of a table's word search, that other repositories' queries embed",
  'core/database/months.ts':
    'empties a month on the database it is given, for the retention of any table split by month',
  'core/database/migrations.ts':
    'applies the migrations on a connection of its own',
  'core/database/readers.ts':
    "reads an outside reader's views' names at migrate; no query",
  'core/database/database.readiness.ts': "the pool's readiness probe",
  'core/database/database.ts': 'the Database type over the driver',
  'core/database/columns.ts': 'column builders for every tables file',
  'core/database/secret-columns.ts':
    "reads a table's columns to find its secret ones; no query",
  'core/database/withheld-columns.ts':
    "reads a table's columns to find those withheld from the app role; no query",
  'core/encryption/encryption.service.ts':
    "builds a blind-index condition for its callers' queries; no query",
  'core/encryption/encrypted-columns.ts':
    'the encrypted column builders and their table metadata',
  'core/encryption/reencryption.service.ts':
    "re-encrypts every discovered encrypted column on the database it is given (a tenant's)",
  'core/metrics/database-pool.metrics.ts':
    "observes the driver's pool; no query",
  'core/http/list-query.ts': 'builds list filters for other repositories',
  'core/http/list-sort.ts': 'builds list sorts for other repositories',
  'core/http/pagination.ts': 'builds cursors for other repositories',
  // iam
  'iam/audit/audit-run.ts':
    'the audit-run targets subquery that other queries embed',
  'iam/organization/memberships.ts':
    'SQL conditions and subqueries that other repositories embed',
  'iam/organization/tree.ts':
    "the unit tree's query helpers, run on the caller's database and shared with SCIM",
  'iam/organization/unit-conditions.ts': 'a column type only',
  'iam/access/access.service.ts':
    "derives each CASL condition's SQL filter, so a condition is written once (rule 5)",
  'iam/access/permissions.ts': 'a column type only',
  'iam/access/permission-catalog.ts':
    'reads table columns to check declared fields; no query',
  'iam/access/unit-directory.ts': "the extension point's SQL types only",
  'iam/auth/account-rows.ts':
    'the movesWithAccount() registry reads table metadata; no query',
  'iam/auth/token-session.ts':
    'SQL expressions over refresh token claims that the store and repositories embed',
  'iam/sso/scim/scim-filter.ts':
    'translates a SCIM filter into the where clause its repositories run; no query',
  // modules
  'modules/webhooks/webhook.transport.ts':
    "the package builds the transport in its own module, where WebhooksRepository isn't provided",
  'modules/attachments/attachments.quota.ts':
    "defineQuota()'s count is handed the database by the quotas module",
  'modules/retention/retention.rules.ts':
    'the declaration types (a table, its age column, a condition) modules pass to forFeature()',
  'modules/sequences/sequences.record.ts':
    'declares a column, and reads a record table chosen at runtime in the forRecord() module',
  'modules/fields/field.ts': 'column and index declarations; no query',
  'modules/fields/fields.ts': 'column and index declarations; no query',
};

const isDrizzle = (from: string) =>
  from === '@nestjs/drizzle' ||
  from === 'drizzle-orm' ||
  from.startsWith('drizzle-orm/');

/** Every module specifier a file imports, packages included. */
const specifiersOf = (file: string) =>
  [
    ...readFileSync(file, 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*'([^']+)'/g,
    ),
  ].map(([, from]) => from!);

const holdsItsOwnQueries = (module: string | undefined) =>
  module !== undefined && !(module in QUERY_ENGINES);

describe('the layers', () => {
  const src = import.meta.dirname;
  const files = sources(src)
    .filter((file) => !isTest(file))
    .map((file) => ({ file, path: relative(src, file) }));

  it('keeps queries out of controllers', () => {
    const found = files
      .filter(({ path }) => path.endsWith('.controller.ts'))
      .flatMap(({ file, path }) =>
        specifiersOf(file)
          .filter((from) => isDrizzle(from) || from.endsWith('.tables.js'))
          .map((from) => `${path} -> ${from}`),
      );
    expect(found).toEqual([]);
  });

  it('keeps queries in repositories', () => {
    const found = files
      .filter(
        ({ file, path }) =>
          holdsItsOwnQueries(moduleOf(src, file)) &&
          !QUERY_FILES.test(path) &&
          !(path in MAY_QUERY),
      )
      .flatMap(({ file, path }) =>
        specifiersOf(file)
          .filter(isDrizzle)
          .map((from) => `${path} -> ${from}`),
      );
    expect(found).toEqual([]);
  });

  it('lists only files that exist', () => {
    const missing = Object.keys(MAY_QUERY).filter(
      (path) => !files.some((file) => file.path === path),
    );
    expect(missing).toEqual([]);
  });
});
