import { TransactionHost } from '@nestjs-cls/transactional';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { ClsService } from 'nestjs-cls';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import { EncryptedColumns } from '../../core/encryption/encrypted-columns.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { reportError } from '../../core/observability/report-error.js';
import { tenancyConfig } from '../../core/tenancy/tenancy.config.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { authConfig } from '../../iam/auth/auth.config.js';
import type { CredentialKind } from './credential-provider.js';
import { CredentialProviders } from './credential-providers.js';
import {
  type CredentialRow,
  ProviderCredentialsRepository,
} from './provider-credentials.repository.js';
import { providerCredentials } from './provider-credentials.tables.js';
import { failureText, openSealed } from './sealed-fields.js';

/** `lastUsedAt` is written at most this often while a credential works. */
const USED_EVERY_MS = 60_000;

/** What chooses a credential, the nearest first. */
export interface CredentialChoice {
  /** The record's own (a campaign's). */
  credentialId?: string | null;
  /** The unit the work belongs to: its own choice, before the tenant's. */
  unitId?: string | null;
}

/** The credential a piece of work goes through. */
export interface CredentialAccount<Client> {
  /** Keep it with what was sent or made, to say which credential it went through. */
  readonly id: string;
  readonly provider: string;
  /** Whose it is: the current tenant's, or the operators'. */
  readonly tenantId: string;
  /**
   * Runs `work` with the provider's client. A failure is kept on the
   * credential for its page and thrown again: nothing else is tried in its
   * place.
   */
  run<T>(work: (client: Client) => Promise<T>): Promise<T>;
  /** The client alone, its use noted nowhere: to check what the provider sent, not to send. */
  client(): Promise<Client>;
}

/** A record chose a credential that is gone, or that is for something else. */
export class CredentialUnavailableError extends Error {}

/**
 * Which credential a piece of work goes through, read at each use, so a
 * change counts at once in every process.
 *
 * ```ts
 * const account = await this.credentials.resolve(SPEECH, { credentialId: campaign.credentialId, unitId: campaign.unitId });
 * const audio = account
 *   ? await account.run((speech) => speech.speak(text))
 *   : await this.environment.speak(text);
 * ```
 */
@EncryptedColumns([providerCredentials.sealedFields])
@Injectable()
export class ProviderCredentials {
  private readonly logger = new Logger('ProviderCredentials');

  constructor(
    private readonly repository: ProviderCredentialsRepository,
    private readonly providers: CredentialProviders,
    private readonly encryption: EncryptionService,
    private readonly tenancy: Tenancy,
    private readonly cls: ClsService,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    @Inject(tenancyConfig.KEY)
    private readonly mode: Pick<ConfigType<typeof tenancyConfig>, 'mode'>,
    @Inject(authConfig.KEY)
    private readonly auth: Pick<
      ConfigType<typeof authConfig>,
      'operatorTenant'
    >,
  ) {}

  /**
   * In the current tenant: the record's own choice, else its unit's, the
   * tenant's, the platform's. Null: none is set, use the environment's. A
   * choice that can't be used is an error, never the next in line.
   */
  async resolve<Client>(
    kind: CredentialKind<Client>,
    { credentialId, unitId }: CredentialChoice = {},
  ): Promise<CredentialAccount<Client> | null> {
    const tenantId = this.tenancy.tenantId();
    if (credentialId) {
      const chosen = await this.repository.findById(credentialId);
      if (chosen?.kind !== kind.key) {
        throw new CredentialUnavailableError(
          `No ${kind.key} credential ${credentialId} in this tenant.`,
        );
      }
      return this.account(kind, chosen, tenantId);
    }
    const row = await this.repository.defaultFor(kind.key, unitId ?? null);
    return row ? this.account(kind, row, tenantId) : this.platform(kind);
  }

  /** The platform's, whatever the current tenant set; null: the environment's. */
  async platform<Client>(
    kind: CredentialKind<Client>,
  ): Promise<CredentialAccount<Client> | null> {
    const tenantId = await this.platformTenantId();
    if (!tenantId) return null;
    const row = await this.tenancy.run(tenantId, () =>
      this.repository.defaultFor(kind.key, null),
    );
    return row ? this.account(kind, row, tenantId) : null;
  }

  /** All the platform's of one provider: whose secret signed an incoming webhook is found by trying each. */
  async platformAccounts<Client>(
    kind: CredentialKind<Client>,
    provider: string,
  ): Promise<CredentialAccount<Client>[]> {
    const tenantId = await this.platformTenantId();
    if (!tenantId) return [];
    const rows = await this.tenancy.run(tenantId, () =>
      this.repository.ofProvider(kind.key, provider),
    );
    return rows.map((row) => this.account(kind, row, tenantId));
  }

  /**
   * The operators' tenant, whose credentials are the platform's: the one
   * OperatorGuard means (OPERATOR_TENANT, or the one tenant with
   * TENANCY=single). Null: none is named.
   */
  async platformTenantId(): Promise<string | null> {
    if (this.mode.mode === 'single') {
      return (await this.tenancy.soleTenant()).id;
    }
    const slug = this.auth.operatorTenant;
    return (slug && (await this.repository.tenantIdBySlug(slug))) || null;
  }

  private account<Client>(
    kind: CredentialKind<Client>,
    row: CredentialRow,
    tenantId: string,
  ): CredentialAccount<Client> {
    let secrets: Record<string, string> = {};
    const client = async () => {
      const declared = this.providers.find(kind.key, row.provider);
      if (!declared) {
        throw new CredentialUnavailableError(
          `The provider ${row.provider} is no longer declared.`,
        );
      }
      secrets = openSealed(
        row.id,
        this.encryption.decrypt(
          providerCredentials.sealedFields,
          row.sealedFields,
          tenantId,
        ),
      );
      return (await declared.adapter.connect({
        ...row.fields,
        ...secrets,
      })) as Client;
    };
    return {
      id: row.id,
      provider: row.provider,
      tenantId,
      client,
      run: async (work) => {
        if (this.cls.isActive() && this.txHost.isTransactionActive()) {
          throw new Error(
            `${kind.key}: use a credential outside a transaction, which would hold a connection for the provider's answer and roll its failure back.`,
          );
        }
        let result;
        try {
          result = await work(await client());
        } catch (error) {
          const text = failureText(error, secrets);
          this.logger.warn(`A credential's use failed: ${text}`, {
            credentialId: row.id,
            kind: kind.key,
            provider: row.provider,
          });
          await this.note(row.id, tenantId, text);
          throw error;
        }
        await this.used(row, tenantId);
        return result;
      },
    };
  }

  private async used(row: CredentialRow, tenantId: string) {
    const fresh =
      row.lastUsedAt && Date.now() - row.lastUsedAt.getTime() < USED_EVERY_MS;
    if (!fresh || row.lastError !== null) {
      await this.note(row.id, tenantId, null);
    }
  }

  /** What was sent is sent: a note that can't be kept fails nothing. */
  private async note(id: string, tenantId: string, error: string | null) {
    try {
      await this.tenancy.run(tenantId, () =>
        this.repository.recordResult(id, error, true),
      );
    } catch (failure) {
      // A frozen tenant's rows can't be written.
      if (databaseErrorKind(failure) !== 'read_only') reportError(failure);
    }
  }
}
