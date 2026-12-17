import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import type { RequestPrincipal, UserPrincipal } from '../auth/principal.js';
import { USER_LIST } from './access.lists.js';
import { AccessPolicy } from './access.policy.js';
import { AccessService } from './access.service.js';
import { ExplanationService } from './explanation.service.js';
import { MembersService } from './members.service.js';

const listUsersInput = z.object({
  active: z
    .boolean()
    .optional()
    .describe(
      'Filter by active status (true for active members, false for deactivated).',
    ),
  emailContains: z
    .string()
    .max(200)
    .optional()
    .describe('Case-insensitive substring match on member email.'),
  nameContains: z
    .string()
    .max(200)
    .optional()
    .describe('Case-insensitive substring match on member display name.'),
  unitId: z
    .uuid()
    .optional()
    .describe(
      'Filter to members belonging directly to this organizational unit id.',
    ),
  limit: z.number().int().min(1).max(50).default(20),
});

const explainAccessInput = z.object({
  userId: z.uuid().describe('The member user id to inspect.'),
  subject: z
    .string()
    .min(1)
    .max(100)
    .describe(
      'The permission subject (e.g. Role, Setting, Approval, Invoice).',
    ),
  recordId: z
    .uuid()
    .optional()
    .describe('Optional record id to evaluate row-level conditions against.'),
});

/** Read-only access-administration tools for the in-app AI assistant. */
@Injectable()
export class AccessAgentTools {
  constructor(
    private readonly access: AccessService,
    private readonly tenancy: Tenancy,
    private readonly members: MembersService,
    private readonly explanations: ExplanationService,
  ) {}

  @AgentFunction({
    name: 'whoami',
    description:
      'Who you act as (a user or an API client), the active tenant (id, name, slug) you act in, and your permissions: each subject and action you hold, with its conditions (mine: only your own records). Call it first to learn what you may do.',
  })
  @Can.Anyone() // The caller's own principal.
  async whoami(
    _input: unknown,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const [tenant, permissions] = await Promise.all([
      user.tenantId ? this.tenancy.find(user.tenantId) : undefined,
      this.access.permissions(user),
    ]);
    return {
      principal:
        user.kind === 'user'
          ? { kind: user.kind, id: user.id, email: user.email, name: user.name }
          : { kind: user.kind, id: user.id, name: user.name },
      tenantId: user.tenantId,
      tenant: tenant
        ? { id: tenant.id, name: tenant.name, slug: tenant.slug }
        : null,
      permissions,
    };
  }

  @AgentFunction({
    name: 'list_users',
    description:
      'Lists members of the current tenant with their active status, roles, and organizational units (same permission as GET /v1/access/users).',
    inputSchema: listUsersInput,
  })
  @Can(AccessPolicy, 'openForSso')
  async listUsers(input: z.infer<typeof listUsersInput>) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.active !== undefined) raw.active = String(input.active);
    if (input.emailContains) raw['email.contains'] = input.emailContains;
    if (input.nameContains) raw['name.contains'] = input.nameContains;
    if (input.unitId) raw.unitId = input.unitId;
    return this.members.page(USER_LIST.schema.parse(raw) as ListQuery);
  }

  @AgentFunction({
    name: 'explain_user_access',
    description:
      'Explains why a member can or cannot perform each action on a subject (or a specific record), including which roles and conditions apply (same as GET /v1/access/users/{id}/explanation). Use an exact subject name from list_permissions instead of guessing.',
    inputSchema: explainAccessInput,
  })
  @Can(AccessPolicy, 'explain')
  async explainUserAccess(
    input: z.infer<typeof explainAccessInput>,
    _context: unknown,
    @CurrentUser() user: UserPrincipal,
  ) {
    return this.explanations.explain(
      user,
      input.userId,
      input.subject,
      input.recordId,
    );
  }
}
