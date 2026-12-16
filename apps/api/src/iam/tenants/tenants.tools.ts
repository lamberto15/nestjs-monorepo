import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { t } from '@nestjs/i18n';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { OperatorGuard } from '../auth/operator-only.js';
import type { Principal } from '../auth/principal.js';
import { TenantSwitchService } from './tenant-switch.service.js';
import { TENANT_LIST } from './tenants.lists.js';
import { TenantsPolicy } from './tenants.policy.js';
import { TenantsService } from './tenants.service.js';

const listTenantsInput = z.object({
  active: z.boolean().optional().describe('Filter by active status.'),
  nameContains: z
    .string()
    .max(200)
    .optional()
    .describe('Case-insensitive substring match on tenant name.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only tenant tools for the in-app AI assistant. */
@Injectable()
export class TenantsAgentTools {
  constructor(
    private readonly tenants: TenantsService,
    private readonly switcher: TenantSwitchService,
    private readonly operators: OperatorGuard,
  ) {}

  @AgentFunction({
    name: 'list_my_tenants',
    description:
      'Lists the active tenants that the signed-in user belongs to, marking which one is currently active (same as GET /v1/auth/tenants).',
  })
  @Can.Anyone() // Always scoped to the signed-in user's own memberships.
  async listMyTenants(
    _input: unknown,
    _context: unknown,
    @CurrentUser() user: Principal,
  ) {
    if (user.kind !== 'user') {
      throw new ForbiddenException({
        code: 'forbidden',
        message: 'Only user sessions can list their own tenants.',
      });
    }
    return { items: await this.switcher.tenantsOf(user) };
  }

  @AgentFunction({
    name: 'list_tenants',
    description:
      'Lists tenants in the deployment (operators only, requiring Access.manageTenants inside the operator tenant; same as GET /v1/tenants).',
    inputSchema: listTenantsInput,
  })
  @Can(TenantsPolicy, 'manageTenants')
  async listTenants(
    input: z.infer<typeof listTenantsInput>,
    _context: unknown,
    @CurrentUser() user: Principal,
  ) {
    if (!(await this.operators.actsAsOperator(user))) {
      throw new ForbiddenException({
        code: 'operator_required',
        message: t('auth.operatorRequired'),
      });
    }
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.active !== undefined) raw.active = String(input.active);
    if (input.nameContains) raw['name.contains'] = input.nameContains;
    return this.tenants.page(TENANT_LIST.schema.parse(raw) as ListQuery);
  }
}
