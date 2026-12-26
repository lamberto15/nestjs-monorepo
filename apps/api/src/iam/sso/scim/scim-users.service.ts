import { SessionService, TokenService } from '@nestjs/authentication';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { TransactionHost } from '@nestjs-cls/transactional';
import {
  patchBodyValidation,
  type ScimPatch,
  scimPatch,
  type ScimPatchOperation,
  type ScimResource,
} from 'scim-patch';
import { z } from 'zod';
import type { DatabaseTransactions } from '../../../core/database/database.js';
import { databaseErrorKind } from '../../../core/database/database-errors.js';
import { JSON_BODY_LIMIT } from '../../../core/http/body-limit.js';
import { httpConfig } from '../../../core/http/http.config.js';
import { Tenancy } from '../../../core/tenancy/tenancy.service.js';
import {
  ACCESS_EVENTS,
  type MemberDeactivatedEvent,
  type MemberReactivatedEvent,
} from '../../access/access.events.js';
import { AccessService } from '../../access/access.service.js';
import { ScimMembers } from '../../access/scim-members.js';
import { RolesService } from '../../access/roles.service.js';
import { AuditService } from '../../audit/audit.service.js';
import type { ClientPrincipal } from '../../auth/principal.js';
import { normalizeEmail } from '../../auth/users.repository.js';
import { emailDomain } from '../email-domain.js';
import { SsoDomainsService } from '../sso-domains.service.js';
import { SCIM_SCHEMA, ScimException } from './scim-error.filter.js';
import { isParsable, scimFilter, scimPage } from './scim-filter.js';
import {
  SCIM_USER_FILTER,
  ScimUsersRepository,
} from './scim-users.repository.js';

/** Azure's `"True"`/`"False"` too: what a PATCH of `active` carries from some IdPs. */
const scimBoolean = z.preprocess(
  (value) =>
    typeof value === 'string' && /^(true|false)$/i.test(value)
      ? value.toLowerCase() === 'true'
      : value,
  z.boolean(),
);

/**
 * A SCIM User as an IdP writes it (RFC 7643 §4.1): `userName` required;
 * the core attributes this API reads checked, the rest (and the
 * enterprise extension) kept as sent, in `scim_users.attributes`, but for a
 * `password`.
 */
export const scimUserSchema = z.looseObject({
  schemas: z.array(z.string()).optional(),
  userName: z.string().trim().min(1).max(320),
  externalId: z.string().max(512).nullish(),
  active: scimBoolean.optional(),
  displayName: z.string().max(200).nullish(),
  name: z
    .looseObject({
      formatted: z.string().max(200).nullish(),
      givenName: z.string().max(200).nullish(),
      familyName: z.string().max(200).nullish(),
    })
    .nullish(),
  emails: z
    .array(
      z.looseObject({
        value: z.string().max(320),
        primary: scimBoolean.optional(),
        type: z.string().max(50).nullish(),
      }),
    )
    .max(20)
    .nullish(),
});
export type ScimUserInput = z.infer<typeof scimUserSchema>;

/**
 * What is never stored, in lower case (attribute names are case-insensitive,
 * RFC 7643 §2.1): the server's own attributes, those with a column, and the
 * password Okta always sends: nobody signs in with it here, and it must not
 * be kept in clear (§9.2).
 */
const NOT_STORED = new Set([
  'id',
  'meta',
  'schemas',
  'active',
  'externalid',
  'password',
]);

interface Row {
  userId: string;
  externalId: string | null;
  attributes: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  email: string;
  active: boolean;
}

/**
 * SCIM 2.0 Users (RFC 7644) of the caller's tenant: the members its
 * identity provider provisions (README.md, "SCIM").
 *
 * - Create: an address of a domain the tenant verified only. The account
 *   with that address is linked (when its own address is proved: else
 *   whoever registered it first would join the tenant) or made (no
 *   password: it signs in through the tenant's SSO), and its membership
 *   made or reactivated.
 * - `active: false` or DELETE deprovisions: the membership is deactivated,
 *   that tenant's sessions and tokens stop acting in it, and what waits
 *   on the person moves on (`access.member-deactivated`), as an
 *   administrator's deactivation does. Its other tenants are untouched; when no active
 *   membership remains anywhere, the account is deactivated (never
 *   deleted), and provisioning or `active: true` brings it back.
 * - Only users the SCIM client provisioned (a `scim_users` row) are its:
 *   others' members are neither listed nor changed.
 * - SCIM never changes an account's address or name: they are the
 *   person's, across tenants. What the IdP sends is kept and answered.
 */
@Injectable()
@ScimMembers()
export class ScimUsersService implements ScimMembers {
  constructor(
    private readonly repository: ScimUsersRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly domains: SsoDomainsService,
    private readonly audit: AuditService,
    private readonly access: AccessService,
    private readonly roles: RolesService,
    private readonly events: EventEmitter2,
    private readonly tenancy: Tenancy,
    @Inject(httpConfig.KEY)
    private readonly http: ConfigType<typeof httpConfig>,
    private readonly sessions: SessionService,
    private readonly tokens: TokenService,
  ) {}

  /** Those of these users the tenant's IdP provisioned: access lists them `managedByScim`. */
  async managedUserIds(userIds: readonly string[]) {
    return new Set(await this.repository.provisionedIds([...userIds]));
  }

  async list(query: { filter?: string; startIndex?: number; count?: number }) {
    const where = scimFilter(query.filter, SCIM_USER_FILTER);
    const page = scimPage(query.startIndex, query.count);
    const [rows, total] = await Promise.all([
      page.limit ? this.repository.list(where, page) : Promise.resolve([]),
      this.repository.count(where),
    ]);
    return {
      schemas: [SCIM_SCHEMA.list],
      totalResults: total,
      startIndex: page.startIndex,
      itemsPerPage: rows.length,
      Resources: rows.map((row) => this.resource(row)),
    };
  }

  async get(id: string) {
    return this.resource(await this.find(id));
  }

  async create(actor: ClientPrincipal, input: ScimUserInput, ip?: string) {
    const tenantId = this.tenancy.tenantId();
    const email = await this.verifiedEmailOf(input);
    let deactivated = false;
    let left = false;
    const userId = await this.unique(() =>
      this.txHost.withTransaction(async () => {
        if (input.externalId) {
          await this.assertExternalIdFree(input.externalId);
        }
        let account = await this.repository.lockUserByEmail(email);
        let created = false;
        if (!account) {
          account = await this.repository.insertUser({
            email,
            name: displayNameOf(input, email),
            passwordHash: null,
            // The tenant proved it holds the domain (its DNS): its IdP's word counts.
            emailVerified: true,
          });
          created = true;
        } else {
          if (
            !account.active &&
            // Deactivated by deprovisioning: provisioning brings it back.
            !(await this.repository.isDeprovisioned(account.id))
          ) {
            throw new ScimException(
              409,
              'The account with this address is deactivated.',
              'uniqueness',
            );
          }
          if (!account.emailVerified) {
            // Else whoever registered the address first, with a password
            // of their choosing, would become this tenant's member.
            throw new ScimException(
              409,
              'An account with this address exists and its address is unproved: it can’t be provisioned.',
              'uniqueness',
            );
          }
        }
        const member = await this.lockMembership(tenantId, account.id);
        const linked = await this.repository.findLink(account.id);
        if (linked) {
          throw new ScimException(
            409,
            'This user is already provisioned.',
            'uniqueness',
          );
        }
        if (!member) {
          await this.repository.insertMembership(tenantId, account.id);
        } else {
          // In no group until the IdP adds them: whatever was left open ends.
          await this.repository.endGroupMemberships(account.id, new Date());
        }
        await this.repository.insert({
          userId: account.id,
          externalId: input.externalId ?? null,
          attributes: attributesOf(input),
        });
        const wasActive = member ? member.active : true;
        const active = input.active ?? true;
        if (active !== wasActive) {
          await this.setActive(actor, tenantId, account.id, active);
          left = !active;
        }
        deactivated = await this.settleAccount(actor, account.id, active, ip);
        await this.audit.record(actor, {
          action: 'scim.user-provisioned',
          targetType: 'user',
          targetId: account.id,
          details: {
            email,
            externalId: input.externalId ?? null,
            accountCreated: created,
            membershipCreated: !member,
            active,
          },
          ip,
        });
        return account.id;
      }),
    );
    if (deactivated) await this.signOutEverywhere(userId);
    this.access.invalidate(tenantId);
    if (left) this.announceLeft(actor, tenantId, userId);
    return this.get(userId);
  }

  /** PUT: the IdP's whole representation replaces what was kept. */
  replace(
    actor: ClientPrincipal,
    id: string,
    input: ScimUserInput,
    ip?: string,
  ) {
    return this.write(actor, id, () => Promise.resolve(input), ip);
  }

  /**
   * Writes the representation `next` makes, under the account's and the
   * membership's locks: a PATCH reads the user it applies to only once it
   * holds them, so two at once never write back each other's stale copy
   * (a rename undoing a deactivation).
   */
  private async write(
    actor: ClientPrincipal,
    id: string,
    next: () => Promise<ScimUserInput>,
    ip?: string,
  ) {
    const tenantId = this.tenancy.tenantId();
    let deactivated = false;
    let left = false;
    await this.unique(() =>
      this.txHost.withTransaction(async () => {
        // The account's lock first, as a creation takes it: never the
        // other way round (a deadlock).
        await this.lockAccount(id);
        await this.lockMembership(tenantId, id);
        const input = await next();
        const before = await this.find(id);
        // PUT and PATCH alike: a new userName is an address of a domain the tenant verified.
        if (
          normalizeEmail(input.userName) !==
            normalizeEmail(this.resource(before).userName) &&
          !(await this.isVerifiedAddress(input.userName))
        ) {
          throw new ScimException(
            400,
            'The userName isn’t an address of a domain the tenant verified.',
            'invalidValue',
          );
        }
        if (input.externalId && input.externalId !== before.externalId) {
          await this.assertExternalIdFree(input.externalId);
        }
        await this.repository.update(id, {
          externalId: input.externalId ?? null,
          attributes: attributesOf(input),
          updatedAt: new Date(),
        });
        const active = input.active ?? before.active;
        if (active !== before.active) {
          await this.setActive(actor, tenantId, id, active);
          left = !active;
          deactivated = await this.settleAccount(actor, id, active, ip);
        }
        await this.audit.record(actor, {
          action: 'scim.user-updated',
          targetType: 'user',
          targetId: id,
          details: {
            email: before.email,
            ...(active !== before.active && {
              active: { from: before.active, to: active },
            }),
            ...((input.externalId ?? null) !== before.externalId && {
              externalId: {
                from: before.externalId,
                to: input.externalId ?? null,
              },
            }),
          },
          ip,
        });
      }),
    );
    if (deactivated) await this.signOutEverywhere(id);
    this.access.invalidate(tenantId);
    if (left) this.announceLeft(actor, tenantId, id);
    return this.get(id);
  }

  /**
   * PATCH (RFC 7644 §3.5.2): the operations applied by scim-patch to the
   * user as answered, the result checked as a PUT's body and written as one.
   */
  async patch(actor: ClientPrincipal, id: string, body: unknown, ip?: string) {
    const operations = patchOperations(body);
    return this.write(actor, id, () => this.patched(id, operations), ip);
  }

  /** The user as it is now (read under write()'s locks), with `operations` applied. */
  private async patched(
    id: string,
    operations: ScimPatchOperation[],
  ): Promise<ScimUserInput> {
    const current = await this.get(id);
    const parsed = scimUserSchema.safeParse(applyPatch(current, operations));
    if (!parsed.success) {
      throw new ScimException(
        400,
        `The patched user is invalid: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
        'invalidValue',
      );
    }
    // As much as a POST or PUT may send. A user already larger (an earlier version's) still changes, but never grows.
    if (sizeOf(parsed.data) > Math.max(JSON_BODY_LIMIT, sizeOf(current))) {
      throw new ScimException(
        400,
        'The patched user’s attributes are larger than one request may be (100 KB).',
        'invalidValue',
      );
    }
    return parsed.data;
  }

  /**
   * DELETE: deprovisioned (the membership deactivated, as `active: false`),
   * out of the IdP's groups, whose members are its users only, and no longer
   * the SCIM client's: a later POST of the same address provisions it again.
   */
  async remove(actor: ClientPrincipal, id: string, ip?: string) {
    const tenantId = this.tenancy.tenantId();
    let deactivated = false;
    let left = false;
    await this.txHost.withTransaction(async () => {
      await this.lockAccount(id);
      await this.lockMembership(tenantId, id);
      const before = await this.find(id);
      if (before.active) {
        await this.setActive(actor, tenantId, id, false);
        left = true;
      }
      deactivated = await this.settleAccount(actor, id, false, ip);
      const groups = await this.repository.endGroupMemberships(id, new Date());
      await this.repository.delete(id);
      await this.audit.record(actor, {
        action: 'scim.user-deprovisioned',
        targetType: 'user',
        targetId: id,
        details: { email: before.email, externalId: before.externalId, groups },
        ip,
      });
    });
    if (deactivated) await this.signOutEverywhere(id);
    this.access.invalidate(tenantId);
    if (left) this.announceLeft(actor, tenantId, id);
  }

  /** Those of `ids` the SCIM client provisioned: a group's members can only be these. */
  async provisioned(ids: string[]) {
    if (!ids.length) {
      return [];
    }
    const known = new Set(
      await this.repository.provisionedMemberIds([...new Set(ids)]),
    );
    return ids.filter((id) => known.has(id));
  }

  /** After the commit: the deactivation setActive() announced inside it (ACCESS_EVENTS). */
  private announceLeft(
    actor: ClientPrincipal,
    tenantId: string,
    userId: string,
  ) {
    this.events.emit(ACCESS_EVENTS.memberDeactivationCommitted, {
      userId,
      tenantId,
      actor,
    } satisfies MemberDeactivatedEvent);
  }

  /**
   * The membership turned on or off in the change's transaction, as an
   * administrator's deactivation (MembersService.update): at least one
   * administrator remains, and what waits on the person moves on
   * (`access.member-deactivated`, awaited: a listener's error rolls back).
   */
  private async setActive(
    actor: ClientPrincipal,
    tenantId: string,
    userId: string,
    active: boolean,
  ) {
    const set = () =>
      this.repository.setMembershipActive(tenantId, userId, active);
    if (active) {
      await set();
    } else {
      await this.roles.keepingAnAdministrator(set);
      await this.events.emitAsync(ACCESS_EVENTS.memberDeactivated, {
        userId,
        tenantId,
        actor,
      } satisfies MemberDeactivatedEvent);
    }
  }

  /**
   * The account follows its memberships: deactivated, never deleted, when
   * deprovisioning leaves it no active membership in any tenant (its
   * sessions and tokens stop working: `users.active`); reactivated, the
   * same account with its data, when SCIM turns one on again. Audited in
   * the change's transaction. Returns whether it deactivated the account:
   * the caller then signs it out everywhere, once that is committed.
   */
  private async settleAccount(
    actor: ClientPrincipal,
    userId: string,
    active: boolean,
    ip?: string,
  ): Promise<boolean> {
    let changed = false;
    if (active) {
      if (await this.repository.unmarkDeprovisioned(userId)) {
        await this.repository.activateUser(userId);
        changed = true;
      }
    } else {
      if (!(await this.repository.hasActiveMembership(userId))) {
        if (await this.repository.deactivateUser(userId)) {
          await this.repository.markDeprovisioned(userId);
          changed = true;
        }
      }
    }
    if (changed) {
      await this.audit.record(actor, {
        action: active
          ? 'scim.account-reactivated'
          : 'scim.account-deactivated',
        targetType: 'user',
        targetId: userId,
        details: { reason: active ? 'membership' : 'no-active-membership' },
        ip,
      });
    }
    return changed && !active;
  }

  /**
   * A deactivated account's browser sessions and token families end (the
   * stores announce each, so its live sockets close too, modules/realtime),
   * as an erased account's do (iam/personal-data). `users.active` already
   * refuses them; this ends what is open.
   */
  private async signOutEverywhere(userId: string) {
    await this.sessions.revokeAll(userId);
    await this.tokens.revokeAll(userId);
  }

  /**
   * An administrator turned a membership back on (MembersService.update):
   * the account this module's deprovisioning deactivated, for want of an
   * active membership, comes back with it, the same account with its data.
   * Any other inactive account stays as it is. In the change's transaction
   * (a failure here rolls the reactivation back), audited
   * `user.account-reactivated`.
   */
  @OnEvent(ACCESS_EVENTS.memberReactivated, { suppressErrors: false })
  async membershipReactivated({ userId, actor, ip }: MemberReactivatedEvent) {
    if (!(await this.repository.unmarkDeprovisioned(userId))) {
      return;
    }
    await this.repository.activateUser(userId);
    await this.audit.record(actor, {
      action: 'user.account-reactivated',
      targetType: 'user',
      targetId: userId,
      details: { reason: 'membership' },
      ip,
    });
  }

  /** The account's row locked until the transaction ends (a creation takes it first too). */
  private async lockAccount(userId: string) {
    if (!z.uuid().safeParse(userId).success) {
      return;
    }
    await this.repository.lockUser(userId);
  }

  /** The membership, locked until the transaction ends; undefined without one. */
  private async lockMembership(tenantId: string, userId: string) {
    if (!z.uuid().safeParse(userId).success) {
      return undefined;
    }
    return this.repository.lockMembership(tenantId, userId);
  }

  private async verifiedEmailOf(input: ScimUserInput) {
    const candidates = [
      ...(input.emails ?? [])
        .slice()
        .sort((a, b) => Number(!!b.primary) - Number(!!a.primary))
        .map((email) => email.value),
      input.userName,
    ];
    const email = candidates.find(
      (value) => z.email().safeParse(value.trim()).success,
    );
    if (!email) {
      throw new ScimException(
        400,
        'The user needs an email address: in emails, or as its userName.',
        'invalidValue',
      );
    }
    if (!(await this.isVerifiedAddress(email))) {
      throw new ScimException(
        400,
        'The address isn’t in a domain the tenant verified.',
        'invalidValue',
      );
    }
    return normalizeEmail(email);
  }

  private async isVerifiedAddress(value: string) {
    return (
      z.email().safeParse(value.trim()).success &&
      this.domains.isVerified(emailDomain(normalizeEmail(value)))
    );
  }

  private async assertExternalIdFree(externalId: string) {
    const taken = await this.repository.findByExternalId(externalId);
    if (taken) {
      throw new ScimException(
        409,
        'Another user has this externalId.',
        'uniqueness',
      );
    }
  }

  /** Two creations at once: the second's unique violation is the 409 the first check gives. */
  private async unique<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (databaseErrorKind(error) === 'unique_violation') {
        throw new ScimException(
          409,
          'This user (or its externalId) is already provisioned.',
          'uniqueness',
        );
      }
      throw error;
    }
  }

  private async find(id: string): Promise<Row> {
    if (!z.uuid().safeParse(id).success) {
      throw new ScimException(404, `User ${id} not found.`);
    }
    const row = await this.repository.findById(id);
    if (!row) {
      throw new ScimException(404, `User ${id} not found.`);
    }
    return row;
  }

  /** The SCIM User answered: what the IdP sent, with the server's own attributes. */
  private resource(row: Row) {
    const base = this.http.appUrl;
    return {
      // Filtered again: an instance of an earlier release kept the password.
      ...attributesOf(row.attributes),
      schemas: [
        SCIM_SCHEMA.user,
        ...(row.attributes[SCIM_SCHEMA.enterpriseUser]
          ? [SCIM_SCHEMA.enterpriseUser]
          : []),
      ],
      id: row.userId,
      ...(row.externalId !== null && { externalId: row.externalId }),
      userName: (row.attributes.userName as string | undefined) ?? row.email,
      active: row.active,
      meta: {
        resourceType: 'User',
        created: row.createdAt.toISOString(),
        lastModified: row.updatedAt.toISOString(),
        location: `${base}/v1/scim/Users/${row.userId}`,
      },
    };
  }
}

const attributesOf = (input: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) =>
        !NOT_STORED.has(key.toLowerCase()) && value !== undefined,
    ),
  );

/** What is stored of it, in bytes. */
const sizeOf = (input: ScimUserInput) =>
  Buffer.byteLength(JSON.stringify(attributesOf(input)));

const displayNameOf = (input: ScimUserInput, email: string) => {
  const name =
    input.displayName?.trim() ||
    input.name?.formatted?.trim() ||
    [input.name?.givenName, input.name?.familyName]
      .filter(Boolean)
      .join(' ')
      .trim();
  return (name || email.split('@')[0] || email).slice(0, 200);
};

/** A PatchOp body's operations, checked by scim-patch. */
export function patchOperations(body: unknown): ScimPatchOperation[] {
  try {
    patchBodyValidation(body as ScimPatch);
  } catch (error) {
    throw patchError(error);
  }
  const operations = (body as ScimPatch).Operations;
  if (operations.length > 100) {
    throw new ScimException(400, 'At most 100 operations.', 'invalidValue');
  }
  return operations;
}

/**
 * How many characters a PATCH may make scim-patch read. Each operation
 * copies the resource, then is read once more for every value in its lists,
 * and those are compared with each other. It can also put values into each
 * of them, so without a limit a few short ones would hold the process.
 */
const PATCH_LIMIT = 5_000_000;

/** `resource` with `operations` applied by scim-patch, one after the other. */
export function applyPatch(resource: object, operations: ScimPatchOperation[]) {
  let patched = resource as ScimResource;
  let read = 0;
  try {
    for (const operation of operations) {
      const { path, value } = operation;
      const keys = typeof value === 'object' ? Object.keys(value ?? {}) : [];
      // A value's keys are paths to scim-patch too, and at each dot it reads the rest of the path again.
      if (
        ![path ?? '', ...keys].every(
          (text) => isParsable(text) && text.split('.').length <= 20,
        )
      ) {
        throw new ScimException(
          400,
          'A path has at most 1,000 characters and 20 parts, and no line break or other control character.',
          'invalidPath',
        );
      }
      const values = listValues(patched);
      read +=
        JSON.stringify(patched).length +
        values * (values + JSON.stringify(operation).length);
      if (read > PATCH_LIMIT) {
        throw new ScimException(
          400,
          'The PATCH goes through too many values: send fewer operations at once, or the whole resource.',
          'invalidValue',
        );
      }
      patched = scimPatch(patched, [operation], {
        mutateDocument: false,
        treatMissingAsAdd: true,
      });
    }
  } catch (error) {
    throw patchError(error);
  }
  return patched;
}

/** How many values its lists hold, those of the lists inside them too. */
const listValues = (value: unknown): number =>
  typeof value === 'object' && value !== null
    ? Object.values(value).reduce<number>(
        (sum, inner) => sum + listValues(inner),
        Array.isArray(value) ? value.length : 0,
      )
    : 0;

/** scim-patch's errors carry their `scimType`; anything else is a bad request. */
function patchError(error: unknown) {
  if (error instanceof ScimException) {
    return error;
  }
  const scimType = (error as { scimCode?: string }).scimCode;
  return new ScimException(
    400,
    (error as Error).message || 'The patch is invalid.',
    (scimType as ConstructorParameters<typeof ScimException>[2]) ??
      'invalidSyntax',
  );
}
