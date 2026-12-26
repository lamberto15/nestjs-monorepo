import { ClsPluginTransactional } from '@nestjs-cls/transactional';
import { TransactionalAdapterDrizzleOrm } from '@nestjs-cls/transactional-adapter-drizzle-orm';
import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { DrizzleModule, getDrizzleToken } from '@nestjs/drizzle';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ClsModule } from 'nestjs-cls';
import { tenancyConfig } from '../tenancy/tenancy.config.js';
import { databaseConfig } from './database.config.js';
import { DatabaseReadiness } from './database.readiness.js';
import type { Database } from './database.js';
import { isolation } from '../tenancy/tenant-isolation.js';
import { withAfterCommit } from './after-commit.js';
import { migrateAll } from './migrations.js';

/**
 * PostgreSQL through Drizzle (DrizzleModule is global), and transactions
 * that follow the call through AsyncLocalStorage (nestjs-cls's
 * transactional plugin, as docs.nestjs.com/data/drizzle recommends): see
 * database.ts for how services use them. Each app instance gets its own
 * pool, closed when the app shuts down. The pool is core/tenancy's: every
 * query is bound to the tenant scope of its context, so no module, and no
 * query outside a transaction, can reach past the tenant wall.
 */
/** How much later than the server's own limit a statement's answer may arrive. */
const ANSWER_MARGIN_MS = 5_000;

@Module({
  imports: [
    DrizzleModule.forRootAsync({
      imports: [
        ConfigModule.forFeature(databaseConfig),
        ConfigModule.forFeature(tenancyConfig),
      ],
      inject: [databaseConfig.KEY, tenancyConfig.KEY],
      // Nest creates nothing that injects the database before this resolves,
      // so pending migrations are applied before the first query.
      useFactory: async (
        config: ConfigType<typeof databaseConfig>,
        tenancy: ConfigType<typeof tenancyConfig>,
      ) => {
        if (config.migrateOnStart) {
          await migrateAll({
            ownerUrl: config.ownerUrl,
            appUrl: config.url,
            maintenanceUrl: config.maintenanceUrl,
          });
        }
        const limits = {
          // pg closes a connection after 10 s of rest, and a new one pays for
          // the sign-in and ten times the first queries (5 ms, not 0.5): every
          // page opened after a pause. Kept, and probed so that no firewall
          // on the way forgets it.
          idleTimeoutMillis: 600_000,
          keepAlive: true,
          keepAliveInitialDelayMillis: 60_000,
          // Fail fast when the pool is exhausted, never hang.
          connectionTimeoutMillis: config.poolTimeoutMs,
          // Server-side limits, so a slow query or a forgotten transaction
          // can't hold a connection for ever (0: none).
          statement_timeout: config.statementTimeoutMs || undefined,
          // The server's answer to a statement comes by then. A connection
          // that died in silence (a failover, a firewall) gives none, and no
          // error for a quarter of an hour: it is dropped.
          query_timeout: config.statementTimeoutMs
            ? config.statementTimeoutMs + ANSWER_MARGIN_MS
            : undefined,
          idle_in_transaction_session_timeout:
            config.idleTxTimeoutMs || undefined,
        };
        const pool = await isolation.connect({
          app: {
            ...limits,
            connectionString: config.url,
            max: config.poolMax,
            application_name: config.applicationName,
          },
          acrossTenants: config.maintenanceUrl
            ? {
                ...limits,
                connectionString: config.maintenanceUrl,
                max: config.maintenancePoolMax,
                application_name: `${config.applicationName}:maintenance`,
              }
            : undefined,
          unscopedReads: tenancy.unscopedReads,
          // Half, so one tenant's slow queries never take every connection.
          tenantConnections:
            tenancy.mode === 'multi'
              ? Math.ceil(config.poolMax / 2)
              : undefined,
        });
        return { db: drizzle({ client: pool }) };
      },
    }),
    // A plugin module is global: TransactionHost and @InjectTransaction()
    // reach every module. A transaction opens its own CLS context where
    // there is none (TenancyModule gives each request one).
    ClsModule.registerPlugins([
      new ClsPluginTransactional({
        adapter: withAfterCommit(
          new TransactionalAdapterDrizzleOrm<Database>({
            drizzleInstanceToken: getDrizzleToken(),
          }),
        ),
        enableTransactionProxy: true,
      }),
    ]),
  ],
  providers: [DatabaseReadiness],
})
export class DatabaseModule {}
