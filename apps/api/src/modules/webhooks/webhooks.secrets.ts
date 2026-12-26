import { Injectable, Logger } from '@nestjs/common';
import { type WebhookEndpointRecord, WebhookEndpoints } from '@nestjs/webhooks';
import {
  SealedStore,
  type SealedStoreRows,
} from '../../core/encryption/sealed-stores.js';
import { WebhooksRepository } from './webhooks.repository.js';

type Config = ConstructorParameters<typeof WebhookEndpoints>[1];
type Endpoint = Pick<WebhookEndpointRecord, 'id' | 'secrets'>;

const BATCH = 500;
/** How the package's sealed secrets start; anything else is one in the clear. */
const SEALED = 'sealed.';

/**
 * The endpoints' signing secrets, which the package seals with the data
 * keys in its own store: a key rotation (modules/encryption-admin) counts
 * them here and moves them to the current key. Only the seal changes: every
 * secret still signing stays, with its dates, so receivers and a rotation's
 * overlap notice nothing.
 *
 * Custom: the package seals a stored secret again only in `rotateSecret()`,
 * which would end that overlap and could undo a rotation made at the same
 * moment. It exports no codec either, so its own is taken from
 * WebhookEndpoints rather than its format copied here.
 */
@SealedStore('nest_webhooks.endpoints.secrets')
@Injectable()
export class WebhookEndpointSecrets implements SealedStoreRows {
  private readonly logger = new Logger('Webhooks');
  private readonly codec: Config['secrets'];
  /** How a secret under the current key starts: `sealed.v1.<key id>.`. */
  private readonly current: string;

  constructor(
    private readonly repository: WebhooksRepository,
    endpoints: WebhookEndpoints,
  ) {
    this.codec = (endpoints['config'] as Config).secrets;
    this.current = `${this.codec.seal('', '').split('.', 3).join('.')}.`;
  }

  async count() {
    const result = { stale: 0, clear: 0 };
    for await (const { secrets } of this.outdated()) {
      const stale = secrets.some(
        ({ secret }) =>
          secret.startsWith(SEALED) && !secret.startsWith(this.current),
      );
      result[stale ? 'stale' : 'clear'] += 1;
    }
    return result;
  }

  async reseal() {
    const result = { rewritten: 0, failed: 0 };
    for await (const endpoint of this.outdated()) {
      let next: Endpoint['secrets'];
      try {
        next = this.resealed(endpoint);
      } catch (error) {
        result.failed += 1;
        this.logger.warn(
          `Endpoint ${endpoint.id} keeps its secrets: ${(error as Error).message}`,
        );
        continue;
      }
      if (await this.repository.replaceSecrets(endpoint, next)) {
        result.rewritten += 1;
      }
    }
    return result;
  }

  /** The secrets still signing, under the current key; the expired ones go, as at the package's next rotation. */
  private resealed({ id, secrets }: Endpoint): Endpoint['secrets'] {
    const now = Date.now();
    return secrets
      .filter(({ expiresAt }) => expiresAt === null || expiresAt > now)
      .map((entry) => ({
        ...entry,
        secret: this.codec.seal(id, this.codec.open(id, entry.secret)),
      }));
  }

  /** The endpoints with a secret not under the current key, a page at a time. */
  private async *outdated() {
    let after = '';
    for (;;) {
      const page = await this.repository.endpointsNotUnder(
        this.current,
        after,
        BATCH,
      );
      yield* page;
      if (page.length < BATCH) return;
      after = page.at(-1)!.id;
    }
  }
}
