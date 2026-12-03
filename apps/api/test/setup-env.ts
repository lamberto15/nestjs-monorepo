import { inject } from 'vitest';
import { createDatabase, databaseUrl } from './postgres.js';

// Each e2e file runs on a copy of the run's migrated template
// (global-setup.ts), owned by the run's owner role, set as the database
// variables before the module under test reads them: nothing to migrate at
// start, no file sees another's rows, and every app connects as the app's
// role, which row-level security binds, as in a deployment.
const database = await createDatabase(
  inject('postgresUrl'),
  inject('databasePrefix'),
  inject('templateDatabase'),
  inject('ownerRole'),
);
Object.assign(process.env, {
  DATABASE_URL: databaseUrl(inject('appUrl'), database.name),
  DATABASE_OWNER_URL: databaseUrl(inject('ownerUrl'), database.name),
  DATABASE_MAINTENANCE_URL: databaseUrl(
    inject('maintenanceUrl'),
    database.name,
  ),
  MIGRATE_ON_START: 'off',
  // Fail on accidental unscoped tenant reads in e2e by default; callers can
  // override via UNSCOPED_TENANT_READS in the environment.
  UNSCOPED_TENANT_READS: process.env.UNSCOPED_TENANT_READS ?? 'fail',
  // This project's Redis (global-setup.ts), unless a test file set its own.
  REDIS_URL: process.env.REDIS_URL ?? inject('redisUrl'),
});
afterAll(() => database.drop());
