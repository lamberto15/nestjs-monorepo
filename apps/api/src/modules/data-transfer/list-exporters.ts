import {
  BadRequestException,
  Injectable,
  type OnModuleInit,
} from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import type { z } from 'zod';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal, RequestPrincipal } from '../../iam/auth/principal.js';
import type { TransferColumn } from './data-transfer.types.js';
import { RecordTransfers } from './record-transfers.js';
import { TENANT_EXPORT } from './tenant-export.js';

/**
 * An export of rows that are no record's: a log the app appends to, the
 * lines of a report over a period. It is listed, started, scheduled
 * (modules/reports), limited and kept as a record's export is.
 */
export interface ListExporter<Filters extends z.ZodObject = z.ZodObject> {
  /** Unique among the exports, a record's path included: `stock-movements`. */
  readonly name: string;
  /** Shown where a person picks it: `Stock movements`. */
  readonly label: string;
  /**
   * The permission subject one must be able to `read`: checked when it is
   * started or scheduled, at each run, and for each link to its file.
   */
  readonly subject: string;
  readonly columns: readonly TransferColumn[];
  /**
   * The filters it takes, sent as texts (`z.coerce`), and `sort` when it has
   * one; any other is refused. Checked when saved, and again at each run.
   */
  readonly filters: Filters;
  /**
   * The rows, a batch at a time. Only those the principal may read:
   * `AccessService.sqlFilter(principal, subject, 'read')` in its query.
   */
  pages(
    principal: RequestPrincipal,
    filters: z.output<Filters>,
  ): AsyncIterable<Record<string, unknown>[]>;
}

/**
 * Marks a provider as an export, in a module that imports DataTransferModule:
 *
 * ```ts
 * @ListExport()
 * @Injectable()
 * export class MovementsExport implements ListExporter<typeof filters> { … }
 * ```
 */
export const ListExport = DiscoveryService.createDecorator<void>();

/** The exports marked `@ListExport()`, found at startup (a name twice stops the app). */
@Injectable()
export class ListExporters implements OnModuleInit {
  private readonly exporters = new Map<string, ListExporter>();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly records: RecordTransfers,
    private readonly access: AccessService,
  ) {}

  onModuleInit() {
    for (const { instance } of this.discovery.getProviders({
      metadataKey: ListExport.KEY,
    })) {
      const exporter = instance as ListExporter | undefined;
      if (!exporter || this.exporters.get(exporter.name) === exporter) continue;
      const { name } = exporter;
      if (
        name === TENANT_EXPORT ||
        this.exporters.has(name) ||
        this.records.find(name)
      ) {
        throw new Error(`Two exports are named "${name}".`);
      }
      this.exporters.set(name, exporter);
    }
  }

  all() {
    return [...this.exporters.values()];
  }

  find(name: string) {
    return this.exporters.get(name);
  }

  mayExport(principal: Principal, { subject }: ListExporter) {
    return this.access.can(principal, 'read', subject);
  }

  /** The filters as the exporter reads them, or a 400 naming each one refused. */
  parse(
    { filters }: ListExporter,
    sent: Record<string, string>,
    sort?: string | null,
  ) {
    const parsed = filters.strict().safeParse(sort ? { ...sent, sort } : sent);
    if (parsed.success) return parsed.data;
    throw new BadRequestException({
      code: 'validation_failed',
      message: 'The filters are invalid.',
      errors: parsed.error.issues.flatMap((issue) =>
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((path) => ({ path, message: 'Unknown filter.' }))
          : [{ path: issue.path.join('.'), message: issue.message }],
      ),
    });
  }
}
