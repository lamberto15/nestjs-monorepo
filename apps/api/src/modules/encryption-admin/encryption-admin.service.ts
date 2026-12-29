import { InjectQueue } from '@nestjs/bullmq';
import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable, Logger } from '@nestjs/common';
import { I18nService } from '@nestjs/i18n';
import type { Queue } from 'bullmq';
import type { Database } from '../../core/database/database.js';
import type { EncryptedColumn } from '../../core/encryption/encrypted-columns.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { ReencryptionService } from '../../core/encryption/reencryption.service.js';
import type { SealedStoreRows } from '../../core/encryption/sealed-stores.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';

/** The queue of the re-encryption jobs. */
export const REENCRYPTION_QUEUE = 'reencryption';

const JOB = 'reencryption';

/** Where values are kept under the data keys: an encrypted column, or a package's store. */
interface Place {
  /** In the database: `webhook_senders.secret`. */
  name: string;
  /** Whether its rows are only seen in their tenant's scope. */
  inTenants: boolean;
  blindIndex: boolean;
  /** Set for a column: it is counted with its scope's others (`counts()`), a store by its own `rows.count()`. */
  column?: EncryptedColumn;
  rows: Partial<SealedStoreRows>;
}

/**
 * Where the keys stand and the work that moves rows to the current ones.
 * core/encryption finds what is under them (`@EncryptedColumns()`,
 * `@SealedStore()`) and rewrites the columns (ReencryptionService); this
 * decides where and when: one pass per tenant (a tenant's rows are only seen
 * in its scope) and one outside every tenant for what belongs to none, each
 * pass a job on the queue.
 */
@Injectable()
export class EncryptionAdminService {
  private readonly logger = new Logger('Reencryption');

  constructor(
    @InjectTransaction() private readonly db: Database,
    private readonly encryption: EncryptionService,
    private readonly reencryption: ReencryptionService,
    private readonly tenancy: Tenancy,
    private readonly i18n: I18nService,
    @InjectQueue(REENCRYPTION_QUEUE) private readonly queue: Queue,
  ) {}

  private places(): Place[] {
    return [
      ...this.encryption.columns().map((entry) => ({
        name: entry.name,
        inTenants: entry.tenantColumn !== undefined,
        blindIndex: entry.blindIndex !== undefined,
        column: entry,
        rows: { reseal: () => this.reencryption.run(this.db, [entry]) },
      })),
      ...this.encryption
        .stores()
        .map((store) => ({ ...store, inTenants: false, blindIndex: false })),
    ];
  }

  /**
   * What the current scope's pass is for: a tenant's columns in each
   * tenant's, the rest outside every one (it would otherwise be counted
   * once per tenant).
   */
  private placesOf(tenantId: string | null) {
    return this.places().filter(
      (place) => place.inTenants === (tenantId !== null),
    );
  }

  /** The rows each of `places` (of the current scope) has to move, by its name: one statement for the columns, then each store's. */
  private async counts(places: Place[]) {
    const counts = await this.reencryption.count(
      this.db,
      places.flatMap(({ column }) => column ?? []),
    );
    for (const { name, rows } of places) {
      if (rows.count) counts[name] = await rows.count();
    }
    return counts;
  }

  /**
   * Runs `work` once outside every tenant, then once in each tenant
   * (deactivated ones too: their rows still hold the old key). Not at all
   * without keys: nothing is under one.
   */
  private async eachScope<T>(work: (tenantId: string | null) => Promise<T>) {
    if (!this.encryption.currentKeyId) return [];
    const results = [await this.tenancy.run(null, () => work(null))];
    const perTenant = await this.tenancy.forEachTenant(
      JOB,
      (tenant) => work(tenant.id),
      { includeInactive: true },
    );
    return [...results, ...perTenant.values()];
  }

  /** The current keys and, wherever values are under them, the rows still on an older one in every tenant. */
  async status() {
    const scopes = await this.eachScope((tenantId) =>
      this.counts(this.placesOf(tenantId)),
    );
    const columns = this.places().map(({ name, blindIndex, rows }) => {
      const counts = scopes.flatMap((scope) => scope[name] ?? []);
      return {
        column: name,
        blindIndex,
        staleRows: sum(counts.map(({ stale }) => stale)),
        clearRows: sum(counts.map(({ clear }) => clear)),
        waitsFor: rows.waitsFor ? this.i18n.translate(rows.waitsFor) : null,
      };
    });
    return {
      enabled: this.encryption.currentKeyId !== undefined,
      dataKeyId: this.encryption.currentKeyId ?? null,
      indexKeyId: this.encryption.currentIndexPrefix()?.slice(0, -1) ?? null,
      upToDate: columns.every((column) => column.staleRows === 0),
      columns,
    };
  }

  /**
   * Queues a job for every scope with rows a pass can move (the hourly
   * schedule and the operators' route). Returns how many it queued; nothing
   * is queried while there are no keys.
   */
  async schedule() {
    const queued = await this.eachScope(async (tenantId): Promise<number> => {
      if (!(await this.anyToMove(tenantId))) {
        return 0;
      }
      // The job's envelope: the tenant to run in, null for the tables of none.
      // While a scope's job is pending, the next hour queues no second one.
      await this.queue.add(
        JOB,
        { tenantId },
        { deduplication: { id: `reencrypt:${tenantId ?? 'global'}` } },
      );
      return 1;
    });
    const total = sum(queued);
    if (total > 0) {
      this.logger.log(`Re-encryption queued for ${total} scope(s)`);
    }
    return total;
  }

  private async anyToMove(tenantId: string | null) {
    const counts = await this.counts(
      this.placesOf(tenantId).filter(({ rows }) => rows.reseal),
    );
    return Object.values(counts).some(({ stale, clear }) => stale + clear > 0);
  }

  /** One pass in the current scope (`tenantId`'s, null outside every one): what a job does. */
  async pass(tenantId: string | null) {
    const result = { rewritten: 0, failed: 0 };
    for (const { rows } of this.placesOf(tenantId)) {
      const done = await rows.reseal?.();
      result.rewritten += done?.rewritten ?? 0;
      result.failed += done?.failed ?? 0;
    }
    return result;
  }

  /** Every pass now, in this process: what the operator CLI does. */
  async runNow() {
    const results = await this.eachScope((tenantId) => this.pass(tenantId));
    return {
      rewritten: sum(results.map(({ rewritten }) => rewritten)),
      failed: sum(results.map(({ failed }) => failed)),
    };
  }
}

const sum = (counts: number[]) =>
  counts.reduce((total, count) => total + count, 0);
