import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  PasswordHasher,
  SessionService,
  TokenService,
} from '@nestjs/authentication';
import { t } from '@nestjs/i18n';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { MailQueue, oneLine } from '../../core/mail/mail.queue.js';
import { Events } from '../../core/outbox/events.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { RolesService } from '../access/roles.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { UserPrincipal } from '../auth/principal.js';
import { DeletionCancelLinks } from './deletion-cancel-links.js';
import { personalDataConfig } from './personal-data.config.js';
import { accountDeletionRequested } from './personal-data.events.js';
import {
  AccountDeletionKeptMail,
  AccountDeletionMail,
} from './personal-data.mails.js';
import { ACCOUNT_DELETION_JOB } from './personal-data.permissions.js';
import { PersonalDataService } from './personal-data.service.js';
import {
  AccountDeletionRepository,
  type Deletion,
} from './account-deletion.repository.js';

/**
 * A person's request to delete their account (README.md): carried out by
 * AccountDeletionJob after ACCOUNT_DELETION_GRACE_DAYS, cancellable until
 * the job starts on it (signed in, or with the mail's link). Each change
 * is one transaction with its audit entry, in no tenant: the account is
 * the person's, whatever tenant the request acts in.
 */
@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly repository: AccountDeletionRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly tenancy: Tenancy,
    private readonly personalData: PersonalDataService,
    private readonly roles: RolesService,
    private readonly audit: AuditService,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly tokens: TokenService,
    private readonly mail: MailQueue,
    private readonly links: DeletionCancelLinks,
    @Inject(personalDataConfig.KEY)
    private readonly config: ConfigType<typeof personalDataConfig>,
    @Optional() private readonly events?: Events,
  ) {}

  /** The account's pending deletion, or undefined. */
  async pending(userId: string): Promise<Deletion | undefined> {
    return this.accountLevel(() => this.repository.findPending(userId));
  }

  /**
   * Schedules the deletion, once the password (when the account has one)
   * was given again; the route also wants a recent sign-in. The password
   * stays because a stolen session's thief could enrol their own second
   * factor and re-authenticate with it. 409 `last_administrator` to the
   * only administrator a tenant's other members have. A pending request is
   * returned as it is, with no new mail. Every other session and every
   * token client is signed out; this session stays, to cancel.
   */
  async request(
    user: UserPrincipal,
    password: string | undefined,
    ip: string | undefined,
    sessionId: string | undefined,
  ) {
    const pending = await this.pending(user.id);
    if (pending) {
      return view(pending);
    }
    const account = await this.accountLevel(() =>
      this.repository.findAccount(user.id),
    );
    if (account?.passwordHash) {
      if (!password) {
        throw new BadRequestException({
          code: 'validation_failed',
          message: t('personalData.passwordRequired'),
          errors: [{ path: 'password', message: t('personalData.required') }],
        });
      }
      if (!(await this.hasher.verify(password, account.passwordHash))) {
        await this.accountLevel(() =>
          this.audit.record(user, {
            action: 'account.deletion-refused',
            targetType: 'user',
            targetId: user.id,
            details: { reason: 'password' },
            ip,
          }),
        );
        // 403, not 401: a web app would read that as signed out.
        throw new ForbiddenException(t('personalData.wrongPassword'));
      }
    }
    const tenants = await this.lastAdministratorOf(user.id);
    if (tenants.length > 0) {
      throw new ConflictException({
        code: 'last_administrator',
        message: t('personalData.lastAdministrator', {
          args: { tenants: tenants.join(', ') },
        }),
      });
    }
    const scheduledFor = new Date(
      Date.now() + this.config.deletionGraceDays * 86_400_000,
    );
    const { row, created } = await this.accountLevel(() =>
      this.txHost.withTransaction(async () => {
        // Two requests at once make one: a second pending one would outlive a cancel.
        await this.repository.lockAccount(user.id);
        const pending = await this.repository.findPending(user.id);
        if (pending) {
          return { row: pending, created: false };
        }
        const inserted = await this.repository.insert({
          userId: user.id,
          scheduledFor,
        });
        await this.audit.record(user, {
          action: 'account.deletion-requested',
          targetType: 'user',
          targetId: user.id,
          details: { scheduledFor: scheduledFor.toISOString() },
          ip,
        });
        await this.events?.publish(
          accountDeletionRequested,
          { userId: user.id, at: new Date().toISOString() },
          { key: user.id },
        );
        return { row: inserted, created: true };
      }),
    );
    if (!created) {
      return view(row);
    }
    // After the commit (the package's stores), as a password change does.
    await this.sessions.revokeAll(user.id, {
      ...(sessionId && { except: sessionId }),
    });
    await this.tokens.revokeAll(user.id);
    await this.mail.send(AccountDeletionMail, {
      to: { name: oneLine(user.name), address: user.email },
      data: {
        name: user.name,
        scheduledFor,
        timezone: user.timezone,
        token: this.links.sign(row),
      },
      locale: user.locale ?? undefined,
    });
    return view(row);
  }

  /**
   * The tenants, by name, whose members the deletion would leave with nobody
   * to manage them. Only active ones are asked: in a closed one nobody could
   * name another administrator, so it would keep the account for good.
   */
  async lastAdministratorOf(userId: string) {
    const names: string[] = [];
    await this.tenancy.forEachTenant(
      ACCOUNT_DELETION_JOB.key,
      async (tenant) => {
        if (await this.roles.isLastAdministrator(userId)) {
          names.push(tenant.name);
        }
      },
      { tenantIds: await this.personalData.tenantsOf(userId) },
    );
    return names;
  }

  /**
   * Mails the person, once per request, that their due deletion waits for
   * another administrator of these tenants: only they can change that.
   */
  async tellKept(request: Deletion, tenants: string[]) {
    if (request.keptMailedAt) return;
    await this.accountLevel(async () => {
      const account = (await this.repository.findAccount(request.userId))!;
      await this.mail.send(AccountDeletionKeptMail, {
        to: { name: oneLine(account.name), address: account.email },
        data: { name: account.name, tenants },
        locale: account.locale ?? undefined,
      });
      await this.repository.markKeptMailed(request.id);
    });
  }

  /** Cancels the pending deletion; 404 when there is none (or the job started on it). */
  async cancel(user: UserPrincipal, ip?: string) {
    const pending = await this.pending(user.id);
    const cancelled =
      pending &&
      (await this.accountLevel(() =>
        this.txHost.withTransaction(async () => {
          if (!(await this.cancelPending(pending.id, user.id))) {
            return false;
          }
          await this.audit.record(user, {
            action: 'account.deletion-cancelled',
            targetType: 'user',
            targetId: user.id,
            ip,
          });
          return true;
        }),
      ));
    if (!cancelled) {
      throw new NotFoundException(t('personalData.noDeletionPending'));
    }
  }

  /**
   * Cancels the deletion a mail's link names, without a sign-in. Every
   * refusal is the same 400: a forged or expired token, a request
   * cancelled or carried out already, an earlier request, an account that
   * doesn't exist. Audited as the person's `account.deletion-cancelled`,
   * `via: link`.
   */
  async cancelByLink(token: string, ip?: string) {
    const invalid = () =>
      new BadRequestException(t('personalData.invalidLink'));
    const claims = await this.links.verify(token);
    if (!claims) {
      throw invalid();
    }
    await this.accountLevel(() =>
      this.txHost.withTransaction(async () => {
        const cancelled = await this.cancelPending(
          claims.deletionId,
          claims.userId,
        );
        const user = cancelled
          ? await this.repository.findAccount(claims.userId)
          : undefined;
        if (!user) {
          throw invalid(); // rolls the update back
        }
        await this.audit.recordAccount(user, {
          action: 'account.deletion-cancelled',
          targetType: 'user',
          targetId: user.id,
          details: { via: 'link' },
          ip,
        });
      }),
    );
  }

  /**
   * Marks the request cancelled if it is still pending and not started,
   * under the account's row lock (the one the job claims it under): true
   * when it did.
   */
  private async cancelPending(id: string, userId: string) {
    await this.repository.lockAccount(userId);
    return this.repository.cancelPending(id, userId);
  }

  /** In no tenant: the account's own entries belong to no tenant's log. */
  private accountLevel<T>(work: () => Promise<T>) {
    return this.tenancy.run(null, work);
  }
}

export const view = (row: Deletion) => ({
  requestedAt: row.requestedAt.toISOString(),
  scheduledFor: row.scheduledFor.toISOString(),
});
