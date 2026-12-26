import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { MetricsService } from '../../core/metrics/metrics.service.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { QuotaRegistration, type StockQuota } from './quota.js';
import { QuotasRepository } from './quotas.repository.js';
import { QuotasService } from './quotas.service.js';

/** The quota whose use is the storage gauges (attachments' `storageBytes`). */
const STORAGE_KEY = 'storageBytes';
/** A collection every few seconds starts a reading this long after the last one ended. */
const TTL_MS = 30_000;
/** The tenants a reading takes at most: with more, they take turns. */
const TENANTS_PER_READING = 500;

interface Reading {
  tenant: string;
  used: number;
  limit: number | null;
  at: number;
}

/**
 * `tenant_storage_bytes{tenant}` and `tenant_storage_limit_bytes{tenant}` (core/metrics):
 * what each active tenant stores and the limit it has (only
 * tenants with one), the `storageBytes` stock quota some module registers.
 * Without that quota there are no gauges. Each tenant is read in its own
 * scope, so a reading takes TENANTS_PER_READING at most, one reading at a
 * time, and a collection reports what is known without waiting for it (the
 * first waits). Shared state: every instance reports the same, aggregate
 * with max().
 */
@Injectable()
export class QuotaMetrics implements OnModuleInit {
  private readonly logger = new Logger(QuotaMetrics.name);
  /** By tenant id, as last read. */
  private readings = new Map<string, Reading>();
  private reading?: Promise<void>;
  private readAt = 0;

  constructor(
    private readonly metrics: MetricsService,
    private readonly discovery: DiscoveryService,
    private readonly tenancy: Tenancy,
    private readonly quotas: QuotasService,
    private readonly repository: QuotasRepository,
  ) {}

  onModuleInit() {
    const quota = this.storageQuota();
    if (!quota) {
      return;
    }
    this.metrics.collect(
      'tenant_storage_bytes',
      'Bytes of files a tenant stores.',
      async () =>
        (await this.read(quota)).map(({ tenant, used }) => ({
          labels: { tenant },
          value: used,
        })),
      'By',
    );
    this.metrics.collect(
      'tenant_storage_limit_bytes',
      'The storage limit of a tenant (only tenants that have one).',
      async () =>
        (await this.read(quota)).flatMap(({ tenant, limit }) =>
          limit === null ? [] : [{ labels: { tenant }, value: limit }],
        ),
      'By',
    );
  }

  /** The `storageBytes` quota, if a module registered it (a registration is in the module that owns the quota). */
  private storageQuota(): StockQuota | undefined {
    for (const wrapper of this.discovery.getProviders()) {
      if (wrapper.instance instanceof QuotaRegistration) {
        const found = wrapper.instance.quotas.find(
          (quota) => quota.key === STORAGE_KEY,
        );
        if (found?.kind === 'stock') return found;
      }
    }
    return undefined;
  }

  private async read(quota: StockQuota) {
    if (!this.reading && Date.now() - this.readAt > TTL_MS) {
      this.reading = this.measure(quota).finally(
        () => (this.reading = undefined),
      );
      this.reading.catch((error: unknown) => {
        // Absent rather than out of date: the next collection asks again.
        this.readings.clear();
        this.logger.warn(`Storage gauges not read: ${String(error)}`);
      });
    }
    if (this.readings.size === 0) await this.reading;
    return [...this.readings.values()];
  }

  private async measure(quota: StockQuota) {
    const active = await this.repository.activeTenantIds();
    const readAt = (id: string) => this.readings.get(id)?.at ?? 0;
    const due = new Set(
      active
        .toSorted((a, b) => readAt(a) - readAt(b))
        .slice(0, TENANTS_PER_READING),
    );
    const fresh = new Map<string, Reading>();
    await this.tenancy
      .forEachTenant(
        'quotas.metrics',
        async (tenant) => {
          fresh.set(tenant.id, {
            tenant: tenant.slug,
            used: await this.repository.count(quota, tenant.id),
            limit: await this.quotas.limitOf(quota, tenant.id),
            at: Date.now(),
          });
        },
        { tenantIds: [...due] },
      )
      .catch((error: unknown) => {
        // Some failed (each is logged there): the others are reported.
        if (fresh.size === 0) throw error;
      });
    this.readings = new Map(
      active.flatMap((id) => {
        const reading = (due.has(id) ? fresh : this.readings).get(id);
        return reading ? [[id, reading]] : [];
      }),
    );
    this.readAt = Date.now();
  }
}
