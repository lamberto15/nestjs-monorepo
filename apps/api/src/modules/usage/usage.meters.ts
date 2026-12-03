import { Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { DiscoveryModule, DiscoveryService } from '@nestjs/core';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { toPage } from '../../core/http/pagination.js';
import { usageConfig } from './usage.config.js';
import { utcDay } from './usage.keys.js';
import { UsageRepository } from './usage.repository.js';

/** Something a tenant does that is counted per UTC day and kept (documents generated, messages sent). */
export interface Meter {
  /** Stable, in the stored rows: `documents.generated`. */
  readonly key: string;
  /** Shown with the history: `Documents generated`. */
  readonly label: string;
}

/**
 * Declares a meter in the module that counts it, and registers it in that
 * module's imports: `UsageModule.forFeature(DOCUMENTS_GENERATED)`.
 */
export function defineMeter(meter: Meter): Meter {
  if (!/^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)*$/.test(meter.key)) {
    throw new Error(
      `Meter key "${meter.key}": words of letters and digits joined by "." (documents.generated).`,
    );
  }
  return Object.freeze(meter);
}

/** Hands a module's meters to UsageMeters (found by discovery, as quotas are). */
export class MeterRegistration {
  constructor(readonly meters: readonly Meter[]) {}
}

/**
 * The meters modules declare: counted per tenant and UTC day in
 * `usage_meters`, kept for plans and billing. Unlike a rate quota
 * (modules/quotas), a meter limits nothing; a module may have both.
 */
@Injectable()
export class UsageMeters implements OnModuleInit {
  private readonly meters = new Map<string, Meter>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly repository: UsageRepository,
    @Inject(usageConfig.KEY)
    private readonly config: ConfigType<typeof usageConfig>,
  ) {}

  onModuleInit() {
    for (const wrapper of this.discovery.getProviders()) {
      if (!(wrapper.instance instanceof MeterRegistration)) continue;
      for (const meter of wrapper.instance.meters) {
        const known = this.meters.get(meter.key);
        if (known && known !== meter) {
          throw new Error(`Two meters have the key "${meter.key}".`);
        }
        this.meters.set(meter.key, meter);
      }
    }
  }

  /**
   * Adds `amount` to the meter's count of `day` (UTC; defaults to today) in
   * the current tenant. Pass `day` (`YYYY-MM-DD` or a `Date`) when counting
   * work that crossed midnight or is tallied asynchronously. In the caller's
   * transaction, if any: counted only if it commits, and the day's row stays
   * locked until then. Nothing with USAGE=off.
   */
  async increment(meter: Meter, amount = 1, day?: Date | string) {
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new TypeError(
        `A meter counts up by a whole number from 1: ${amount}.`,
      );
    }
    if (this.meters.get(meter.key) !== meter) {
      throw new Error(
        `The meter "${meter.key}" is not registered: UsageModule.forFeature(meter).`,
      );
    }
    const targetDay = resolveDay(day);
    if (!this.config.enabled) return;
    await this.repository.addToMeter(meter.key, targetDay, amount);
  }

  /** A page of the tenant's counts per meter and day, newest first unless sorted. */
  async page(query: ListQuery) {
    const [rows, total] = await this.repository.meterPage(query);
    const page = toPage(rows, query, total);
    return {
      ...page,
      items: page.items.map((row) => ({
        ...row,
        label: this.meters.get(row.meter)?.label ?? null,
      })),
    };
  }
}

const ISO_DATE = z.iso.date();

function resolveDay(day?: Date | string): string {
  if (day === undefined) return utcDay();
  if (day instanceof Date) {
    if (Number.isNaN(day.getTime())) {
      throw new TypeError('Meter day must be a valid Date.');
    }
    return notAhead(utcDay(day));
  }
  const parsed = ISO_DATE.safeParse(day);
  if (!parsed.success) {
    throw new TypeError(
      `Meter day must be an ISO calendar date (YYYY-MM-DD): ${day}.`,
    );
  }
  return notAhead(parsed.data);
}

/** A day after today (UTC) counts work not done yet: refused. ISO dates compare as strings. */
function notAhead(day: string) {
  if (day > utcDay()) {
    throw new TypeError(`Meter day is after today (UTC): ${day}.`);
  }
  return day;
}

/**
 * `UsageMeters` without the rest of UsageModule (its global interceptor
 * keeps its place among AppModule's imports): what `UsageModule.forFeature()`
 * brings to the module that counts.
 */
@Module({
  imports: [ConfigModule.forFeature(usageConfig), DiscoveryModule],
  providers: [UsageMeters, UsageRepository],
  exports: [UsageMeters],
})
export class UsageMetersModule {}
