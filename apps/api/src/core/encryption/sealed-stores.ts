import { DiscoveryService } from '@nestjs/core';

/**
 * Values under DATA_ENCRYPTION_KEYS that a module keeps outside the columns
 * `encrypted()` declares, because a package stores them (the webhook
 * endpoints' secrets, the workflows' payloads): what a key rotation
 * (modules/encryption-admin) counts before it says the old keys may leave,
 * and moves to the current one. Every method runs outside every tenant, and
 * only while there are keys. A module that hands the data keys to a package
 * marks a provider `@SealedStore('<where in the database>')`, found by
 * discovery: no list kept anywhere.
 *
 * ```ts
 * @SealedStore('nest_webhooks.endpoints.secrets')
 * @Injectable()
 * export class WebhookEndpointSecrets implements SealedStoreRows { … }
 * ```
 */
export interface SealedStoreRows {
  /**
   * How many rows hold a value the current key does not open (`stale`), and
   * how many of the others one in the clear, from before there were keys,
   * that `reseal()` would seal (`clear`).
   */
  count(): Promise<{ stale: number; clear: number }>;
  /**
   * Rewrites them under the current key. Run again, it does what is left; a
   * value that doesn't open is counted (`failed`) and never changed. Left
   * out where nothing can rewrite them: `waitsFor` says what then takes
   * them away.
   */
  reseal?(): Promise<{ rewritten: number; failed: number }>;
  /** The key of the text saying what (core/i18n), read as "waiting for …". */
  readonly waitsFor?: string;
}

/** Marks the provider of a store's values under the data keys, by where they are. */
export const SealedStore = DiscoveryService.createDecorator<string>();
