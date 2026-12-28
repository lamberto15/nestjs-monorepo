import { randomUUIDv7 } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { I18nService, t } from '@nestjs/i18n';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import { EncryptionService } from '../../core/encryption/encryption.service.js';
import { validationException } from '../../core/http/problem-details.filter.js';
import { abortable } from '../../core/queues/abortable.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessService } from '../../iam/access/access.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { CredentialRefusedError } from './credential-provider.js';
import {
  CredentialProviders,
  type DeclaredCredentialProvider,
} from './credential-providers.js';
import { ProviderCredentials } from './provider-credentials.js';
import { ProviderCredentialsRepository } from './provider-credentials.repository.js';
import type {
  CreateProviderCredential,
  ProviderCredentialView,
  SetCredentialDefault,
  UpdateProviderCredential,
} from './provider-credentials.schemas.js';
import { providerCredentials } from './provider-credentials.tables.js';
import {
  failureText,
  hintsOf,
  openSealed,
  sealedText,
} from './sealed-fields.js';

/** The longest a provider may take to say whether it accepts a credential. */
const CHECK_TIMEOUT_MS = 15_000;

type Row = Awaited<ReturnType<ProviderCredentialsRepository['list']>>[number];

/** The credentials of the current tenant, as their page sets them: checked, sealed and audited, never read back. */
@Injectable()
export class ProviderCredentialsService {
  private readonly logger = new Logger('ProviderCredentials');

  constructor(
    private readonly repository: ProviderCredentialsRepository,
    private readonly providers: CredentialProviders,
    private readonly credentials: ProviderCredentials,
    private readonly encryption: EncryptionService,
    private readonly tenancy: Tenancy,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly i18n: I18nService,
  ) {}

  async listProviders() {
    return {
      items: this.providers.all().map((declared) => ({
        kind: declared.kind,
        kindLabel: this.kindLabel(declared.kind),
        key: declared.key,
        label: declared.label,
        checked: declared.adapter.check !== undefined,
        fields: declared.fields,
      })),
      platform: await this.isPlatform(),
    };
  }

  async list(): Promise<{ items: ProviderCredentialView[] }> {
    const rows = await this.repository.list();
    const defaults = await this.repository.listDefaults();
    return {
      items: rows.map((row) => {
        const uses = defaults.filter((use) => use.credentialId === row.id);
        return view(
          row,
          uses.some((use) => use.unitId === null),
          uses.flatMap((use) => use.unitId ?? []),
        );
      }),
    };
  }

  async create(
    user: UserPrincipal,
    { kind, provider, name, fields }: CreateProviderCredential,
    ip?: string,
  ) {
    await this.assertMayChange(user);
    const declared = this.providers.find(kind, provider);
    if (!declared) {
      throw validationException([
        { path: ['provider'], message: 'Unknown provider.' },
      ]);
    }
    const id = randomUUIDv7();
    const values = await this.checked(declared, id, fields);
    await this.write(async () => {
      const first = !(await this.repository.hasKind(kind));
      await this.repository.insert({ id, kind, provider, name, ...values });
      await this.audit.record(user, {
        action: 'provider-credential.created',
        targetType: 'providerCredential',
        targetId: id,
        details: { kind, provider, name },
        ip,
      });
      // Who connects the first account means to use it.
      if (first) await this.setDefault(user, kind, { credentialId: id }, ip);
    });
    return this.get(id);
  }

  /** Asks the provider about a saved credential again, and keeps the answer on it. */
  async test(id: string) {
    const row = await this.repository.findById(id);
    if (!row) throw notFound();
    const declared = this.providers.find(row.kind, row.provider);
    if (!declared?.adapter.check) {
      throw new UnprocessableEntityException({
        code: 'credential_not_checkable',
        message: `${declared?.label ?? row.provider} can't be asked about a credential.`,
      });
    }
    const secrets = openSealed(
      id,
      this.encryption.decrypt(
        providerCredentials.sealedFields,
        row.sealedFields,
      ),
    );
    const refusal = await this.ask(
      declared,
      { ...row.fields, ...secrets },
      secrets,
    );
    await this.repository.recordResult(id, refusal, false);
    return this.get(id);
  }

  async update(
    user: UserPrincipal,
    id: string,
    { name, fields }: UpdateProviderCredential,
    ip?: string,
  ) {
    await this.assertMayChange(user);
    const before = await this.repository.findById(id);
    if (!before) throw notFound();
    const { kind, provider } = before;
    let values = {};
    if (fields) {
      const declared = this.providers.find(kind, provider);
      if (!declared) {
        throw new UnprocessableEntityException({
          code: 'credential_provider_gone',
          message: `The provider ${provider} is no longer declared.`,
        });
      }
      values = {
        ...(await this.checked(declared, id, fields)),
        // What the old ones failed with says nothing of these.
        lastError: null,
        lastErrorAt: null,
      };
    }
    await this.write(async () => {
      await this.repository.update(id, { ...values, ...(name && { name }) });
      await this.audit.record(user, {
        action: 'provider-credential.updated',
        targetType: 'providerCredential',
        targetId: id,
        details: {
          kind,
          provider,
          name: name ?? before.name,
          // Which fields were sent, never what they hold.
          fields: fields ? Object.keys(fields) : [],
        },
        ip,
      });
    });
    return this.get(id);
  }

  async remove(user: UserPrincipal, id: string, ip?: string) {
    await this.assertMayChange(user);
    await this.write(async () => {
      const row = await this.repository.delete(id);
      if (!row) throw notFound();
      await this.audit.record(user, {
        action: 'provider-credential.deleted',
        targetType: 'providerCredential',
        targetId: id,
        details: { kind: row.kind, provider: row.provider, name: row.name },
        ip,
      });
    });
  }

  /** Which credential a kind goes through in the tenant, or in one of its units; null: none of its own. */
  async setDefault(
    user: UserPrincipal,
    kind: string,
    { credentialId, unitId = null }: SetCredentialDefault,
    ip?: string,
  ) {
    await this.assertMayChange(user);
    if (unitId && !(await this.repository.unitExists(unitId))) {
      throw new UnprocessableEntityException({
        code: 'unit_not_found',
        message: `Organizational unit ${unitId} not found.`,
      });
    }
    await this.write(async () => {
      let targetId: string;
      if (credentialId) {
        const row = await this.repository.findById(credentialId);
        if (!row) throw notFound();
        if (row.kind !== kind) {
          throw new UnprocessableEntityException({
            code: 'credential_wrong_kind',
            message: t('providerCredentials.wrongKind'),
          });
        }
        await this.repository.setDefault(kind, unitId, credentialId);
        targetId = credentialId;
      } else {
        const cleared = await this.repository.clearDefault(kind, unitId);
        if (!cleared) return;
        targetId = cleared.credentialId;
      }
      await this.audit.record(user, {
        action: credentialId
          ? 'provider-credential.default-set'
          : 'provider-credential.default-removed',
        targetType: 'providerCredential',
        targetId,
        details: { kind, unitId },
        ip,
      });
    });
  }

  /** The owning module's text (`credentialKinds.<kind>` in its catalog), else the kind itself. */
  private kindLabel(kind: string) {
    const key = `credentialKinds.${kind}`;
    return this.i18n.exists(key) ? this.i18n.translate(key) : kind;
  }

  private async get(id: string) {
    const { items } = await this.list();
    const found = items.find((item) => item.id === id);
    if (!found) throw notFound();
    return found;
  }

  private async isPlatform() {
    return (
      (await this.credentials.platformTenantId()) === this.tenancy.tenantId()
    );
  }

  /**
   * The operators' tenant's carry everyone's sign-in and reset links: a
   * provider of one's own there reads them, so only who holds everything
   * may change them.
   */
  private async assertMayChange(user: UserPrincipal) {
    if (
      (await this.isPlatform()) &&
      !(await this.access.can(user, 'manage', 'all'))
    ) {
      throw new ForbiddenException({
        code: 'administrator_required',
        message: t('providerCredentials.administratorRequired'),
      });
    }
  }

  /** The row's values for fields that fit the provider's schema and that it accepts. */
  private async checked(
    declared: DeclaredCredentialProvider,
    id: string,
    fields: Record<string, string>,
  ) {
    const parsed = declared.schema.strict().safeParse(fields);
    if (!parsed.success) {
      throw validationException(
        parsed.error.issues.map((issue) => ({
          path: ['fields', ...issue.path],
          message: issue.message,
        })),
      );
    }
    const values = Object.entries(parsed.data as Record<string, string>).filter(
      ([, value]) => value !== undefined,
    );
    const secret = ([field]: [string, string]) =>
      declared.secrets.includes(field);
    const secrets = Object.fromEntries(values.filter(secret));
    const reason = await this.ask(
      declared,
      Object.fromEntries(values),
      secrets,
    );
    if (reason !== null) {
      throw new UnprocessableEntityException({
        code: 'credential_refused',
        message: t('providerCredentials.refused', {
          args: { provider: declared.label, reason },
        }),
      });
    }
    return {
      fields: Object.fromEntries(values.filter((entry) => !secret(entry))),
      sealedFields: this.encryption.encrypt(
        providerCredentials.sealedFields,
        sealedText(id, secrets),
      ),
      hints: hintsOf(secrets),
    };
  }

  /** Asks the provider, outside any transaction: why it says no, null when it takes them. 502 when it can't be asked. */
  private async ask(
    declared: DeclaredCredentialProvider,
    values: Record<string, string>,
    secrets: Record<string, string>,
  ): Promise<string | null> {
    if (!declared.adapter.check) return null;
    try {
      await abortable(
        AbortSignal.timeout(CHECK_TIMEOUT_MS),
        declared.adapter.check(values),
      );
      return null;
    } catch (error) {
      const reason = failureText(error, secrets);
      if (error instanceof CredentialRefusedError) return reason;
      const provider = declared.label;
      this.logger.warn(`${provider} could not be asked: ${reason}`);
      throw new BadGatewayException({
        code: 'credential_check_failed',
        message: t('providerCredentials.checkFailed', { args: { provider } }),
      });
    }
  }

  private async write(work: () => Promise<void>) {
    try {
      await this.txHost.withTransaction(work);
    } catch (error) {
      switch (databaseErrorKind(error)) {
        case 'unique_violation':
          throw new ConflictException({
            code: 'credential_name_taken',
            message: t('providerCredentials.nameTaken'),
          });
        case 'foreign_key_violation':
          throw new ConflictException({
            code: 'credential_in_use',
            message: t('providerCredentials.inUse'),
          });
        default:
          throw error;
      }
    }
  }
}

const notFound = () => new NotFoundException('No such provider credential.');

const view = (
  row: Row,
  isDefault: boolean,
  unitIds: string[],
): ProviderCredentialView => ({
  id: row.id,
  kind: row.kind,
  provider: row.provider,
  name: row.name,
  fields: row.fields,
  hints: row.hints,
  isDefault,
  unitIds,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  lastError: row.lastError,
  lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});
