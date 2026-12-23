import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { inject } from 'vitest';
import { createDatabase, databaseUrl } from '../../../test/postgres.js';
import { MIGRATIONS_FOLDER, migrateAll } from './migrations.js';
import { monthStart } from './months.js';

/** `2026_12`, the month `shift` months after this one. */
const label = (shift: number) =>
  monthStart(new Date(), shift).toISOString().slice(0, 7).replace('-', '_');

describe('tables split by month (e2e)', () => {
  let database: Awaited<ReturnType<typeof createDatabase>>;
  let root: string;
  let owner: pg.Client;
  let app: pg.Client;
  let maintenance: pg.Client;
  const logged: string[] = [];

  /** The migrate step, with a table split by month among the project's own. */
  const migrate = async () => {
    logged.length = 0;
    await migrateAll(
      {
        ownerUrl: databaseUrl(inject('ownerUrl'), database.name),
        appUrl: databaseUrl(inject('appUrl'), database.name),
        maintenanceUrl: databaseUrl(inject('maintenanceUrl'), database.name),
      },
      {
        migrations: [
          { migrationsFolder: MIGRATIONS_FOLDER },
          { migrationsFolder: root, migrationsTable: '__probe_migrations' },
        ],
        log: (line) => logged.push(line),
      },
    );
  };
  const tables = async () => {
    const { rows } = await owner.query<{ name: string; rows: string }>(
      `select tableoid::regclass::text as name, count(*) as rows from probe group by 1 order by 1`,
    );
    return rows.map((row) => `${row.name}: ${row.rows}`);
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'months-'));
    mkdirSync(join(root, '20260101000000_probe'));
    writeFileSync(
      join(root, '20260101000000_probe', 'migration.sql'),
      `CREATE TABLE "probe" ("id" integer NOT NULL, "at" timestamptz(3) NOT NULL, PRIMARY KEY ("at", "id")) PARTITION BY RANGE ("at");`,
    );
    database = await createDatabase(
      inject('postgresUrl'),
      inject('databasePrefix'),
      undefined,
      inject('ownerRole'),
    );
    await migrate();
    [owner, app, maintenance] = (
      ['ownerUrl', 'appUrl', 'maintenanceUrl'] as const
    ).map(
      (role) =>
        new pg.Client({
          connectionString: databaseUrl(inject(role), database.name),
        }),
    ) as [pg.Client, pg.Client, pg.Client];
    await Promise.all([owner, app, maintenance].map((c) => c.connect()));
  }, 60_000);
  afterAll(async () => {
    await Promise.all([owner, app, maintenance].map((c) => c?.end()));
    await database?.drop();
    rmSync(root, { recursive: true, force: true });
  });

  it('gives a table this month, the next 24 and a rest, once', async () => {
    const { rows } = await owner.query<{ name: string }>(
      `select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
       where i.inhparent = 'probe'::regclass order by 1`,
    );
    expect(rows.map((row) => row.name)).toEqual([
      ...Array.from({ length: 25 }, (_, month) => `probe_${label(month)}`),
      'probe_rest',
    ]);
    await migrate();
    expect(logged.filter((line) => line.includes('"probe"'))).toEqual([]);
  });

  it("moves a row whose month had no table to that month's, at the next migrate", async () => {
    await app.query(
      `insert into probe values (1, '2019-05-31T23:59:59.999Z'), (2, '2019-06-01T00:00:00Z'), (3, now())`,
    );
    const now = `partitions.probe_${label(0)}: 1`;
    expect(await tables()).toEqual([now, 'partitions.probe_rest: 2']);
    await migrate();
    expect(logged).toContain('Table "probe": 2 month(s) made.');
    expect(await tables()).toEqual([
      'partitions.probe_2019_05: 1',
      'partitions.probe_2019_06: 1',
      now,
    ]);
  });

  it('keeps the months it has while the table is busy, and lets it work', async () => {
    await app.query(`insert into probe values (4, '2018-01-15T00:00:00Z')`);
    await maintenance.query('begin; select from probe');
    await migrate();
    expect(logged).toContain(
      'Table "probe" is busy: its new months wait for the next migrate.',
    );
    await maintenance.query('commit');
    await migrate();
    expect(await tables()).toContain('partitions.probe_2018_01: 1');
  });

  it('shows a month by its own name to nobody, and lets the maintenance role alone empty it', async () => {
    const month = 'partitions.probe_2019_05';
    await expect(app.query(`select from ${month}`)).rejects.toThrow(
      'permission denied for schema partitions',
    );
    await expect(maintenance.query(`select from ${month}`)).rejects.toThrow(
      'permission denied for table',
    );
    // A grant made by hand: no policy of the month's own lets a row through.
    const role = inject('appUrl').split('//')[1]!.split(':')[0]!;
    await owner.query(
      `grant usage on schema partitions to ${role}; grant select, truncate on ${month} to ${role}`,
    );
    expect((await app.query(`select from ${month}`)).rowCount).toBe(0);
    await owner.query(
      `revoke usage on schema partitions from ${role}; revoke all on ${month} from ${role}`,
    );
    await maintenance.query(`truncate ${month}`);
    expect(await tables()).not.toContain(`${month}: 1`);
  });
});
