import { randomBytes } from 'node:crypto';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';
import type { ConfigType } from '@nestjs/config';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import { queuesConfig, runsWorkers } from '../../core/queues/queues.config.js';
import { tenancyConfig } from '../../core/tenancy/tenancy.config.js';
import type { Tenant } from '../../core/tenancy/tenancy.tables.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AuditService } from '../audit/audit.service.js';
import { authConfig } from '../auth/auth.config.js';
import { isPlaceholderEmail } from '../auth/onboarding.js';
import { normalizeEmail } from '../auth/users.repository.js';
import { accessConfig } from './access.config.js';
import { SEED_JOB } from './access.permissions.js';
import { AccessSeederRepository } from './access-seeder.repository.js';
import { RolesService } from './roles.service.js';
import { SystemContext } from './system-context.js';

/**
 * On a deployment's first start (no user yet): the first tenant (the
 * operators', OPERATOR_TENANT or made from ADMIN_TENANT_NAME; with
 * TENANCY=single the one tenant) with Administrator and the declared seed
 * roles, and the first administrator, its member, from ADMIN_EMAIL and
 * ADMIN_PASSWORD (generated and logged once when unset). As the system
 * principal (`system:seed`), the actor of its `user.seeded` entry. Later
 * starts change nothing but one thing: an administrator still on the
 * placeholder ADMIN_EMAIL is flagged for onboarding. Nothing where
 * FIRST_START_SEED is off (the operator CLI).
 *
 * Then, where workers run, every tenant's untouched seed roles get the
 * permissions a later release added to their declarations
 * (`RolesService.reconcileSeedRoles()`), in the background: a start
 * doesn't wait on a walk of every tenant.
 */
@Injectable()
export class AccessSeeder
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger('Access');
  private reconciling?: Promise<void>;

  constructor(
    private readonly repository: AccessSeederRepository,
    private readonly tenancy: Tenancy,
    private readonly system: SystemContext,
    private readonly roles: RolesService,
    private readonly audit: AuditService,
    private readonly passwordHasher: PasswordHasher,
    @Inject(accessConfig.KEY)
    private readonly config: ConfigType<typeof accessConfig>,
    @Inject(authConfig.KEY)
    private readonly auth: ConfigType<typeof authConfig>,
    @Inject(tenancyConfig.KEY)
    private readonly tenancyMode: ConfigType<typeof tenancyConfig>,
    @Inject(queuesConfig.KEY)
    private readonly queues: ConfigType<typeof queuesConfig>,
  ) {}

  async onApplicationBootstrap() {
    // The operator CLI is no first start (FIRST_START_SEED off): a fresh
    // database stays empty for `tenant:import`.
    if (this.tenancyMode.seed) {
      await this.firstStart();
    }
    if (runsWorkers(this.queues.role)) {
      this.reconciling = this.reconcileSeedRoles().catch((error: unknown) =>
        this.logger.error(
          `Seed roles not brought up to date: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }

  /** The walk finishes before the pool closes. */
  async beforeApplicationShutdown() {
    await this.reconciling;
  }

  /** In every tenant, as `system:seed`: the seed permissions its untouched seed roles lack. */
  async reconcileSeedRoles() {
    const added = await this.tenancy.forEachTenant(
      'access:seed-roles',
      (tenant) =>
        this.system.run(
          SEED_JOB,
          (system) => this.roles.reconcileSeedRoles(system),
          { tenantId: tenant.id, transaction: false },
        ),
      { includeInactive: true },
    );
    const changed = [...added.values()].filter((roles) => roles.length).length;
    if (changed > 0) {
      this.logger.log(
        `Seed roles brought up to date in ${changed} tenant(s): the permissions a release added to them.`,
      );
    }
  }

  private async firstStart() {
    if (await this.anyUser()) {
      await this.requirePlaceholderOnboarding();
      return;
    }
    const configured = this.config.adminPassword;
    const password = configured || randomBytes(18).toString('base64url');
    // scrypt before the lock: the lock is held for milliseconds, not a hash.
    const passwordHash = await this.passwordHasher.hash(password);
    const email = normalizeEmail(this.config.adminEmail);
    const onboarding = this.config.adminOnboarding;
    const tenant = await this.firstTenant();
    const seeded = await this.system.run(
      SEED_JOB,
      async (system) => {
        // Every process of a first start runs this at once: exactly one
        // seeds, the others find it done.
        await this.repository.lockSeed();
        if (await this.repository.anyUser()) return false;
        const { administratorId } = await this.roles.seedTenantRoles();
        const userId = await this.repository.insertUser({
          email,
          name: 'Administrator',
          passwordHash,
          emailVerified: true,
          // The first sign-in must replace a placeholder address and a
          // generated password (OnboardingGuard).
          onboardingEmail: onboarding && isPlaceholderEmail(email),
          onboardingPassword: onboarding && !configured,
        });
        await this.repository.insertMembership(tenant.id, userId);
        await this.repository.insertGrant(userId, administratorId);
        await this.audit.record(system, {
          action: 'user.seeded',
          targetType: 'user',
          targetId: userId,
          details: { email, tenant: tenant.slug },
        });
        return true;
      },
      { tenantId: tenant.id },
    );
    if (seeded) {
      this.logger.log(
        `Seeded the tenant "${tenant.name}" and its roles: ${[
          'administrator',
          ...this.roles.seedRoleKeys(),
        ].join(', ')}.`,
      );
      this.logger.warn(
        configured
          ? `Created the first administrator ${email} (password from ADMIN_PASSWORD).`
          : `Created the first administrator ${email} with password ${password} (shown once; set ADMIN_PASSWORD to choose it, and change it after signing in).`,
      );
    }
  }

  /**
   * The tenant the first administrator joins: TENANCY=single's one (made
   * here if Tenancy hasn't yet), else the operators' by slug, made when
   * missing. Instances starting together: the slug's unique key keeps it one.
   */
  private async firstTenant(): Promise<Tenant> {
    const single = this.tenancyMode.mode === 'single';
    const slug = single
      ? 'default'
      : (this.auth.operatorTenant ?? slugOf(this.config.adminTenantName));
    return this.tenancy.run(null, async () => {
      const existing = single
        ? await this.repository.oldestTenant()
        : await this.repository.tenantBySlug(slug);
      if (existing) return existing;
      try {
        return await this.tenancy.create({
          slug,
          name: single ? 'Default' : this.config.adminTenantName,
        });
      } catch (error) {
        if (databaseErrorKind(error) !== 'unique_violation') throw error;
        return (await this.repository.tenantBySlug(slug))!;
      }
    });
  }

  /**
   * The administrator seeded on the placeholder ADMIN_EMAIL while
   * onboarding was off, since turned on: flagged so their next request
   * asks for a real address. Only the verified account on exactly that
   * address; once changed nothing matches. One idempotent statement.
   */
  private async requirePlaceholderOnboarding() {
    const email = normalizeEmail(this.config.adminEmail);
    if (!this.config.adminOnboarding || !isPlaceholderEmail(email)) return;
    const flagged = await this.system.run(
      SEED_JOB,
      async (system) => {
        const ids = await this.repository.requireEmailOnboarding(email);
        for (const id of ids) {
          await this.audit.record(system, {
            action: 'user.onboarding-required',
            targetType: 'user',
            targetId: id,
            details: { email },
          });
        }
        return ids.length;
      },
      { tenantId: null },
    );
    if (flagged > 0) {
      this.logger.warn(
        `The administrator ${email} still has the placeholder address: its next sign-in asks for a real one (ADMIN_ONBOARDING=off to skip).`,
      );
    }
  }

  /** Whether any account exists: one row read, not a count. */
  private async anyUser() {
    return this.tenancy.run(null, () => this.repository.anyUser());
  }
}

/** A tenant's handle from its name: `Acme Corp` → `acme-corp`. */
export const slugOf = (name: string) =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'tenant';
