import { InjectTransaction } from '@nestjs-cls/transactional';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PayloadCodecs } from '@nestjs/workflows/core';
import { and, gt, like, min, type SQL, sql } from 'drizzle-orm';
import { bigint, jsonb, pgSchema, text } from 'drizzle-orm/pg-core';
import type { Database } from '../database/database.js';
import { encryptionConfig } from '../encryption/encryption.config.js';
import {
  SealedStore,
  type SealedStoreRows,
} from '../encryption/sealed-stores.js';
import { workflowPayloadCodec } from './workflow-payload.codec.js';

/*
 * The columns of the package's own tables (`nest_workflows`,
 * PostgresWorkflowStore's schema version 1) that hold payloads. Not a
 * `*.tables.ts` file, so drizzle-kit writes no DDL for them.
 */
const store = pgSchema('nest_workflows');
const instances = store.table('instances', {
  input: jsonb('input'),
  output: jsonb('output'),
  error: jsonb('error'),
  customStatus: jsonb('custom_status'),
  cancelReason: text('cancel_reason'),
  signalCursor: bigint('signal_cursor', { mode: 'number' }).notNull(),
});
const journal = store.table('journal', { entry: jsonb('entry').notNull() });
const signals = store.table('signals', {
  id: bigint('id', { mode: 'number' }).notNull(),
  payload: jsonb('payload'),
});
const schedules = store.table('schedules', { input: jsonb('input') });

/**
 * The workflows' payloads under a key that is no longer the current one
 * (`$wf1:aes-256-gcm:<key id>.…`, workflow-payload.codec.ts), counted for a
 * key rotation (modules/encryption-admin). Counted only: a running workflow
 * reads and writes them, and they go with it. Payloads from before there
 * were keys are JSON that needs none.
 *
 * shortcut: each count reads a whole table; once one outlasts
 * DATABASE_STATEMENT_TIMEOUT_MS, run `keys:status` with a longer one.
 */
@SealedStore('nest_workflows')
@Injectable()
export class WorkflowPayloadsRepository implements SealedStoreRows {
  readonly waitsFor = 'workflows.payloadsWaitFor';

  constructor(
    @InjectTransaction() private readonly db: Database,
    @Inject(encryptionConfig.KEY)
    private readonly encryption: ConfigType<typeof encryptionConfig>,
  ) {}

  async count() {
    const under = this.underAnotherKey();
    const { input, output, error, customStatus, cancelReason } = instances;
    let stale = await this.db.$count(
      instances,
      under(
        sql`concat_ws(' ', ${input}, ${output}, ${error}, ${customStatus}, ${cancelReason})`,
      ),
    );
    stale += await this.db.$count(journal, under(sql`${journal.entry}::text`));
    stale += await this.db.$count(
      signals,
      and(
        under(sql`${signals.payload}::text`),
        // Only what an instance may still take: the newest is never purged.
        gt(
          signals.id,
          this.db
            .select({ first: min(instances.signalCursor) })
            .from(instances),
        ),
      ),
    );
    stale += await this.db.$count(
      schedules,
      under(sql`${schedules.input}::text`),
    );
    return { stale, clear: 0 };
  }

  /** The condition "holds a payload under a key that is not the current one", of a row's text. */
  private underAnotherKey() {
    const codec = workflowPayloadCodec(this.encryption.dataKeys)!;
    // As the engine stores one: `$wf1:<codec>:<key id>.<encrypted>`.
    const payload = new PayloadCodecs([codec]).encode('', {
      field: 'input',
    }) as string;
    const current = payload.slice(0, payload.indexOf('.') + 1);
    const any = current.slice(0, current.lastIndexOf(':') + 1);
    return (row: SQL) => like(sql`replace(${row}, ${current}, '')`, `%${any}%`);
  }
}
