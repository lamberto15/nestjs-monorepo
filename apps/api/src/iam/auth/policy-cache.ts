import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import type { Redis } from 'ioredis';
import { afterCommit } from '../../core/database/after-commit.js';
import { closeRedis, REDIS } from '../../core/redis/redis.js';

/** What a message on the channel carries for every tenant's policies. */
const EVERY_TENANT = '*';

/**
 * The tenants' sign-in rules (two-factor, session limits, SSO required),
 * which every request asks for and an administrator changes a few times a
 * year: kept in memory per instance, as AccessService keeps abilities. A
 * change calls `invalidate()`: this instance forgets at once, the others on
 * a Redis pub/sub message, so it applies from the next request everywhere. A
 * message lost (Redis away) leaves an old rule for MAX_AGE_MS at most. The
 * session, the account and its membership are never kept: they are read on
 * every request.
 */
@Injectable()
export class PolicyCache implements OnModuleInit, OnApplicationShutdown {
  static readonly MAX_AGE_MS = 60_000;
  static readonly MAX_ENTRIES = 10_000;
  private readonly logger = new Logger(PolicyCache.name);
  /** This instance, so it ignores its own messages coming back. */
  private readonly instanceId = randomUUID();
  /**
   * The loads themselves, so concurrent misses share one, and one under way
   * when its tenant is invalidated is left to its callers and never kept.
   */
  private readonly entries = new Map<
    string,
    { value: Promise<unknown>; until: number }
  >();
  private subscriber?: Redis;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    private readonly txHost: TransactionHost,
  ) {}

  /** Pub/sub channels ignore ioredis' key prefix: the prefix goes into the name. */
  private get channel() {
    return `${this.redis.options.keyPrefix ?? ''}auth-policy:invalidate`;
  }

  async onModuleInit() {
    this.subscriber = this.redis.duplicate();
    this.subscriber.on('message', (_channel: string, message: string) => {
      const [from, scope] = message.split(' ');
      if (from !== this.instanceId && scope) this.forget(scope);
    });
    await this.subscriber.subscribe(this.channel);
  }

  async onApplicationShutdown() {
    if (this.subscriber) await closeRedis(this.subscriber);
  }

  /**
   * The rule `name` of a tenant (null: the platform's), loaded when it isn't
   * kept. Shared by its readers: never change it. In a transaction it is
   * always loaded and not kept: the transaction may have changed it, and may
   * still roll back.
   */
  get<T>(
    name: string,
    tenantId: string | null,
    load: () => Promise<T>,
  ): Promise<T> {
    if (this.txHost.isTransactionActive()) return load();
    const key = `${tenantId ?? EVERY_TENANT} ${name}`;
    const kept = this.entries.get(key);
    if (kept && kept.until > Date.now()) return kept.value as Promise<T>;
    const value = load();
    const entry = { value, until: Date.now() + PolicyCache.MAX_AGE_MS };
    this.entries.delete(key);
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    if (this.entries.size > PolicyCache.MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    return value;
  }

  /** Once the change has committed: forgets the tenant's rules (null: everyone's, the platform's too), here and on every instance. */
  invalidate(tenantId: string | null) {
    return afterCommit(() => {
      const scope = tenantId ?? EVERY_TENANT;
      this.forget(scope);
      void this.redis
        .publish(this.channel, `${this.instanceId} ${scope}`)
        .catch((error: unknown) =>
          this.logger.warn(
            `A sign-in policy's change was not announced to the other instances (Redis: ${String(error)}); they apply the old one for up to ${PolicyCache.MAX_AGE_MS} ms.`,
          ),
        );
    });
  }

  private forget(scope: string) {
    if (scope === EVERY_TENANT) return this.entries.clear();
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${scope} `)) this.entries.delete(key);
    }
  }
}
