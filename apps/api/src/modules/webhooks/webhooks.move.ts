import { Injectable } from '@nestjs/common';
import { type WebhookEndpoint, WebhookEndpoints } from '@nestjs/webhooks';
import { PostgresWebhookStore } from '@nestjs/webhooks/postgres';
import {
  TenantStore,
  type TenantStoreRows,
} from '../../core/tenancy/tenant-stores.js';
import { WebhooksRepository } from './webhooks.repository.js';

type MovedEndpoint = WebhookEndpoint & { tenant: string; secret: string };

/**
 * The tenant's outgoing webhook endpoints, which the package keeps in its
 * own store (`nest_webhooks`), moved with the tenant (modules/tenant-move):
 * each with its id, state and current signing secret. The secret is read
 * in the clear here and sealed again on the target with its keys (bound to
 * the same endpoint id), so receivers keep verifying. A secret still
 * signing in a rotation's overlap does not move, nor does the delivery log.
 */
@TenantStore('webhook_endpoints')
@Injectable()
export class WebhookEndpointsMove implements TenantStoreRows {
  constructor(
    private readonly repository: WebhooksRepository,
    private readonly endpoints: WebhookEndpoints,
    private readonly store: PostgresWebhookStore,
  ) {}

  async rows() {
    const rows: MovedEndpoint[] = [];
    for (const clientId of await this.repository.clientIds()) {
      for (const endpoint of await this.of(clientId)) {
        const secret = await this.endpoints.getSecret(endpoint.id, {
          tenant: clientId,
        });
        rows.push({ ...endpoint, tenant: clientId, secret });
      }
    }
    return rows;
  }

  async restore(_tenantId: string, rows: unknown[]) {
    const clients = new Set(await this.repository.clientIds());
    for (const { secret, ...endpoint } of rows as MovedEndpoint[]) {
      if (!clients.has(endpoint.tenant)) {
        throw new Error(
          `Endpoint ${endpoint.id} is of no API client of the tenant.`,
        );
      }
      const here = await this.store.getEndpoint(endpoint.id);
      if (here && here.tenant !== endpoint.tenant) {
        throw new Error(`Endpoint ${endpoint.id} is another client's here.`);
      }
      // A rerun after a stop between the two writes: only the secret is missing.
      if (here?.secrets.length) continue;
      if (!here) await this.store.createEndpoint({ ...endpoint, secrets: [] });
      await this.endpoints.rotateSecret(endpoint.id, {
        tenant: endpoint.tenant,
        secret,
        overlap: 0,
      });
    }
  }

  async count() {
    let total = 0;
    for (const clientId of await this.repository.clientIds()) {
      total += (await this.of(clientId)).length;
    }
    return total;
  }

  /** Every endpoint of a client, a page at a time. */
  private async of(clientId: string) {
    const all: WebhookEndpoint[] = [];
    for (;;) {
      const page = await this.endpoints.list({
        tenant: clientId,
        limit: 100,
        offset: all.length,
      });
      all.push(...page);
      if (page.length < 100) return all;
    }
  }
}
