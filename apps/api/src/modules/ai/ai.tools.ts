import { AgentFunction, type AgentFunctionContext } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  type OnModuleInit,
  SetMetadata,
} from '@nestjs/common';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { t } from '@nestjs/i18n';
import { z } from 'zod';
import {
  API_HTTP_METHODS,
  ApiCatalogService,
  normalizePath,
} from '../../core/http/api-catalog.service.js';
import {
  extractCallerContext,
  type IncomingHttpRequestLike,
  InternalApiInvoker,
} from '../../core/http/internal-api-invoker.service.js';
import { AccessPolicy } from '../../iam/access/access.policy.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import { RolesService } from '../../iam/access/roles.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { SettingsPolicy } from '../settings/settings.policy.js';
import { SettingsService } from '../settings/settings.service.js';
import { AiActionsService } from './ai-actions.service.js';

/**
 * Metadata keys of `@nestjs/ai` and `@nestjs/authorization`, checked at boot
 * by `AiToolChecks`. Neither package exports these keys publicly;
 * `ai.tools.spec.ts` checks them against what the installed decorators write,
 * so an upgrade that renames one fails there.
 */
export const AGENT_FUNCTION_METADATA = 'nestjs:ai:agent-function';
export const CAN_METADATA = 'authorization:can';
export const CAN_ANYONE_METADATA = 'authorization:can-anyone';
export const AI_WRITE_PROPOSAL_METADATA = 'ai:write-proposal';

/**
 * Marks an `@AgentFunction()` as a human-in-the-loop write proposal tool that
 * queues an `ai_actions` approval card instead of mutating data directly.
 * `AiToolChecks` refuses any tool requiring a write ability unless marked.
 */
export const AiWriteProposal = () =>
  SetMetadata(AI_WRITE_PROPOSAL_METADATA, true);

/** Write abilities rejected unless explicitly marked `@AiWriteProposal()` (mirrors McpToolChecks). */
const WRITE_ABILITIES = new Set(['create', 'update', 'delete', 'restore']);

const askUserInput = z.object({
  questions: z
    .array(
      z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe('Short question identifier (e.g. "action", "scope").'),
        prompt: z
          .string()
          .trim()
          .min(1)
          .max(300)
          .describe('The question shown to the user.'),
        description: z
          .string()
          .trim()
          .max(300)
          .optional()
          .describe('Optional short helper text below the question.'),
        multiple: z
          .boolean()
          .default(false)
          .describe('True if the user may select more than one option.'),
        allowCustom: z
          .boolean()
          .default(true)
          .describe('True to allow typing a custom answer below the choices.'),
        options: z
          .array(
            z.object({
              id: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .describe('Short option identifier.'),
              label: z
                .string()
                .trim()
                .min(1)
                .max(120)
                .describe('Clickable choice label shown to the user.'),
              description: z
                .string()
                .trim()
                .max(240)
                .optional()
                .describe('Optional secondary description for the choice.'),
            }),
          )
          .min(2)
          .max(8),
      }),
    )
    .min(1)
    .max(5),
});

const listSettingsInput = z.object({
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe(
      'Optional case-insensitive filter matching setting key, label, or description (e.g. "mfa", "sso", "ai").',
    ),
});

const proposeUpdateSettingInput = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe('The setting key to update (e.g. "auth.mfaRequired").'),
  value: z
    .unknown()
    .describe(
      'The new typed value for the setting (boolean, number, string, or object).',
    ),
  scope: z
    .enum(['tenant', 'unit', 'user'])
    .default('tenant')
    .describe('Scope to apply the setting at (default: tenant).'),
  scopeId: z
    .uuid()
    .optional()
    .describe('Unit id or user id when scope is unit or user.'),
});

const proposeInviteUserInput = z.object({
  email: z.email().describe('Email address of the person to invite.'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional display name for the new account.'),
  roleIds: z
    .array(z.uuid())
    .max(20)
    .default([])
    .describe(
      'Role UUIDs to assign (call list_roles first to look up valid IDs).',
    ),
  unitIds: z
    .array(z.uuid())
    .max(20)
    .optional()
    .describe('Optional organizational unit UUIDs.'),
});

const proposeCreateRoleInput = z.object({
  name: z.string().trim().min(1).max(100).describe('Role display name.'),
  description: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe('Optional short description of what this role grants.'),
  permissions: z
    .array(
      z.object({
        subject: z.string().trim().min(1).max(100),
        action: z.string().trim().min(1).max(100),
        conditions: z
          .array(
            z.object({
              key: z.string().trim().min(1).max(100),
              params: z.record(z.string(), z.unknown()).optional(),
            }),
          )
          .default([]),
        fields: z.array(z.string().trim().min(1).max(100)).optional(),
      }),
    )
    .min(1)
    .max(100)
    .describe(
      'Permissions granted to the role (call list_permissions first for valid subjects/actions).',
    ),
});

const searchApiInput = z.object({
  query: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe('Keywords matching endpoint path, tag, summary, or description.'),
  tag: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe('Optional OpenAPI tag filter (e.g. access, settings, webhooks).'),
  method: z
    .enum(API_HTTP_METHODS)
    .optional()
    .describe('Optional HTTP method filter.'),
  limit: z.number().int().min(1).max(40).default(20),
});

const describeApiInput = z.object({
  method: z.enum(API_HTTP_METHODS).describe('HTTP method of the endpoint.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Endpoint path from search_api, e.g. /v1/access/roles/{id}.'),
});

const callApiInput = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe(
      'Concrete GET endpoint path starting with /, e.g. /v1/access/roles.',
    ),
  query: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional query parameters object.'),
});

const WRITE_HTTP_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

const proposeApiCallInput = z.object({
  method: z.enum(WRITE_HTTP_METHODS).describe('HTTP write method.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe('Concrete endpoint path starting with /, e.g. /v1/webhooks.'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Short plain-language description of what this change does for the Approve/Deny card.',
    ),
  query: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional query parameters object.'),
  body: z
    .unknown()
    .optional()
    .describe('JSON request body matching describe_api requestBody.schema.'),
  ifMatch: z
    .string()
    .max(256)
    .optional()
    .describe('Optional ETag header value when the endpoint accepts If-Match.'),
  idempotencyKey: z
    .string()
    .max(256)
    .optional()
    .describe('Optional Idempotency-Key header value for POST calls.'),
});

function toApiToolError(status: number, data: unknown): HttpException {
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>;
    return new HttpException(
      {
        ...(typeof obj.code === 'string' && { code: obj.code }),
        message:
          typeof obj.detail === 'string'
            ? obj.detail
            : typeof obj.message === 'string'
              ? obj.message
              : typeof obj.title === 'string'
                ? obj.title
                : 'Request failed.',
        ...(Array.isArray(obj.errors) && { errors: obj.errors }),
      },
      status,
    );
  }
  return new HttpException(
    typeof data === 'string' && data ? data : 'Request failed.',
    status,
  );
}

/**
 * Built-in admin, introspection, interactive prompt, and confirmed-write
 * proposal tools for the in-app AI assistant. Every tool executes as
 * `@CurrentUser()` inside the caller's tenant with the same `@Can()` policies
 * as the HTTP routes; write proposals never mutate data until approved.
 */
@Injectable()
export class AiAssistantTools {
  constructor(
    private readonly catalog: PermissionCatalog,
    private readonly roles: RolesService,
    private readonly settings: SettingsService,
    private readonly actions: AiActionsService,
    private readonly apiCatalog: ApiCatalogService,
    private readonly invoker: InternalApiInvoker,
  ) {}

  @AgentFunction({
    name: 'ask_user',
    description:
      'Displays interactive clickable choice buttons (and an optional custom text input) in the chat UI so the user can answer by clicking instead of typing. Use this whenever asking the user to choose between concrete options or clarifying next steps. After calling ask_user, do not repeat the options as text; wait for the user to reply.',
    inputSchema: askUserInput,
  })
  @Can.Anyone() // Renders interactive UI choices to the caller; performs no reads or writes.
  askUser(input: z.infer<typeof askUserInput>) {
    return {
      status: 'awaiting_user_response' as const,
      questions: input.questions,
    };
  }

  @AgentFunction({
    name: 'list_permissions',
    description:
      'Lists every permission in the app catalog: subjects, actions, available conditions, fields, and system jobs. Requires access-administration permission (same as GET /v1/access/catalog).',
  })
  @Can(AccessPolicy, 'open')
  listPermissions() {
    return {
      subjects: this.catalog.view(),
      systemJobs: this.catalog.systemJobsView(),
    };
  }

  @AgentFunction({
    name: 'list_roles',
    description:
      'Lists the roles defined in the current tenant with their descriptions and granted permissions. Requires access-administration permission (same as GET /v1/access/roles).',
  })
  @Can(AccessPolicy, 'open')
  async listRoles() {
    const items = await this.roles.list();
    return {
      items: items.map((role) => ({
        id: role.id,
        key: role.key,
        name: role.name,
        description: role.description,
        system: role.system,
        permissions: role.permissions,
        members: role.members,
      })),
    };
  }

  @AgentFunction({
    name: 'list_settings',
    description:
      'Lists workspace settings and feature flags visible to the caller, with their effective values, defaults, scopes, and descriptions (secrets are masked; non-public settings require Setting.read).',
    inputSchema: listSettingsInput,
  })
  @Can.Anyone() // Filtered inside SettingsService.effective() by Setting.read and public flag.
  async listSettings(
    { q }: z.infer<typeof listSettingsInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const items = await this.settings.effective(user);
    const needle = q?.toLowerCase();
    const filtered = needle
      ? items.filter(
          (item) =>
            item.key.toLowerCase().includes(needle) ||
            item.label.toLowerCase().includes(needle) ||
            (item.description?.toLowerCase().includes(needle) ?? false),
        )
      : items;
    return {
      items: filtered.map((item) => ({
        key: item.key,
        label: item.label,
        description: item.description,
        flag: item.flag,
        secret: item.secret,
        scopes: item.scopes,
        value: item.value,
        source: item.source,
        default: item.default,
        canEdit: item.canEdit,
      })),
    };
  }

  @AgentFunction({
    name: 'propose_update_setting',
    description:
      'Proposes updating a non-secret workspace setting and displays an Approve/Deny confirmation card to the user. Does NOT apply the change until the user clicks Approve. Requires Setting.update.',
    inputSchema: proposeUpdateSettingInput,
  })
  @AiWriteProposal()
  @Can(SettingsPolicy, 'update')
  async proposeUpdateSetting(
    input: z.infer<typeof proposeUpdateSettingInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const decl = this.settings.declaration(input.key);
    if (decl.secret) {
      throw new BadRequestException(t('ai.secretSettingRefused'));
    }
    return this.actions.propose(user, {
      action: 'settings.update',
      summary: `Update setting ${input.key} (${input.scope}) to ${JSON.stringify(input.value)}`,
      payload: {
        key: input.key,
        value: input.value,
        scope: input.scope,
        ...(input.scopeId && { scopeId: input.scopeId }),
      },
    });
  }

  @AgentFunction({
    name: 'propose_invite_user',
    description:
      'Proposes inviting a new member to this tenant and displays an Approve/Deny confirmation card to the user. Does NOT send the invitation until the user clicks Approve. Requires Access.manageUsers.',
    inputSchema: proposeInviteUserInput,
  })
  @AiWriteProposal()
  @Can(AccessPolicy, 'manageUsers')
  proposeInviteUser(
    input: z.infer<typeof proposeInviteUserInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return this.actions.propose(user, {
      action: 'invitations.create',
      summary: `Invite ${input.email}${input.name ? ` (${input.name})` : ''} to this workspace`,
      payload: {
        email: input.email,
        ...(input.name && { name: input.name }),
        roleIds: input.roleIds,
        ...(input.unitIds && { unitIds: input.unitIds }),
      },
    });
  }

  @AgentFunction({
    name: 'propose_create_role',
    description:
      'Proposes creating a new role with the given permissions and displays an Approve/Deny confirmation card to the user. Does NOT create the role until the user clicks Approve. Requires Access.manageRoles.',
    inputSchema: proposeCreateRoleInput,
  })
  @AiWriteProposal()
  @Can(AccessPolicy, 'manageRoles')
  proposeCreateRole(
    input: z.infer<typeof proposeCreateRoleInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return this.actions.propose(user, {
      action: 'roles.create',
      summary: `Create role "${input.name}" with ${input.permissions.length} permission(s)`,
      payload: {
        name: input.name,
        ...(input.description && { description: input.description }),
        permissions: input.permissions,
      },
    });
  }

  @AgentFunction({
    name: 'search_api',
    description:
      'Searches all OpenAPI endpoints in this workspace by keyword, tag, or HTTP method. Use with describe_api and call_api/propose_api_call whenever no dedicated shortcut tool covers what the user wants.',
    inputSchema: searchApiInput,
  })
  @Can.Anyone() // Public route catalog metadata only; calls enforce @Can() and RLS.
  searchApi(input: z.infer<typeof searchApiInput>) {
    const result = this.apiCatalog.search(input);
    return {
      ...result,
      ...(result.items.length === 0 && {
        availableTags: this.apiCatalog.tags(),
      }),
    };
  }

  @AgentFunction({
    name: 'describe_api',
    description:
      'Returns parameters, query schema, JSON requestBody schema, and header requirements (If-Match, Idempotency-Key) for one endpoint returned by search_api.',
    inputSchema: describeApiInput,
  })
  @Can.Anyone() // Route metadata only; execution checks caller permissions.
  describeApi({ method, path }: z.infer<typeof describeApiInput>) {
    const detail = this.apiCatalog.describe(method, path);
    if (!detail) {
      throw new NotFoundException(
        `Endpoint ${method} ${path} is not in the agent API catalog.`,
      );
    }
    return detail;
  }

  @AgentFunction({
    name: 'call_api',
    description:
      'Executes any read-only GET endpoint discovered via search_api as the signed-in caller inside their tenant, enforcing all route guards, @Can() policies, and field permissions.',
    inputSchema: callApiInput,
  })
  @Can.Anyone() // Invoker runs the full HTTP guard, @Can(), Tenancy/RLS, and validation pipeline.
  async callApi(
    { path, query }: z.infer<typeof callApiInput>,
    context: AgentFunctionContext<IncomingHttpRequestLike>,
  ) {
    const res = await this.invoker.invoke(
      extractCallerContext(context?.request),
      { method: 'GET', path, query },
    );
    if (!res.ok) {
      throw toApiToolError(res.status, res.data);
    }
    return {
      status: res.status,
      ...(res.etag && { etag: res.etag }),
      ...(res.truncated && { truncated: true }),
      data: res.data,
    };
  }

  @AgentFunction({
    name: 'propose_api_call',
    description:
      'Proposes any write API call (POST, PUT, PATCH, DELETE) found via search_api and describe_api, and displays an interactive Approve/Deny confirmation card in the chat UI. Does NOT mutate data until the user clicks Approve.',
    inputSchema: proposeApiCallInput,
  })
  @AiWriteProposal()
  @Can.Anyone() // Queues a confirmation proposal only; execution runs via caller HTTP request on Approve.
  proposeApiCall(
    input: z.infer<typeof proposeApiCallInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const [basePath] = input.path.split('?', 1);
    const normalized = normalizePath(basePath ?? input.path);
    const matched = this.apiCatalog.match(input.method, normalized);
    if (!matched) {
      throw new ForbiddenException({
        code: 'api_route_not_allowed',
        message: `Endpoint ${input.method} ${normalized} is not available for agent invocation.`,
      });
    }
    const body = normalizeJsonBody(input.body);
    return this.actions.propose(user, {
      action: 'api.call',
      summary: input.summary,
      payload: {
        method: input.method,
        path: input.path,
        ...(input.query && { query: input.query }),
        ...(body !== undefined && { body }),
        ...(input.ifMatch && { ifMatch: input.ifMatch }),
        ...(input.idempotencyKey && { idempotencyKey: input.idempotencyKey }),
      },
    });
  }
}

function normalizeJsonBody(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

/**
 * Refuses boot when any `@AgentFunction()` in the application lacks a
 * permission check (`@Can()` or `@Can.Anyone()`) or declares a write ability.
 * Mirrors `McpToolChecks` so the Phase 1 assistant stays strictly read-only
 * and never exposes an unguarded tool.
 */
@Injectable()
export class AiToolChecks implements OnModuleInit {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit() {
    const problems: string[] = [];
    const seen = new Set<object>();
    for (const { instance } of this.discovery.getProviders()) {
      if (!instance || typeof instance !== 'object' || seen.has(instance)) {
        continue;
      }
      seen.add(instance);
      const prototype = Object.getPrototypeOf(instance) as Record<
        string,
        unknown
      > | null;
      if (!prototype) continue;
      const type = prototype.constructor as (() => unknown) & { name: string };
      for (const name of this.scanner.getAllMethodNames(prototype)) {
        const method = prototype[name] as () => unknown;
        const fn = this.reflector.get<unknown>(AGENT_FUNCTION_METADATA, method);
        if (!fn) continue;
        const where = `${type.name}.${name}`;
        const checked = [CAN_METADATA, CAN_ANYONE_METADATA].some(
          (key) =>
            this.reflector.get<unknown>(key, method) !== undefined ||
            this.reflector.get<unknown>(key, type) !== undefined,
        );
        if (!checked) {
          problems.push(`${where}: declares no @Can() or @Can.Anyone()`);
        }
        const writes = [method, type]
          .flatMap(
            (host) =>
              this.reflector.get<{ ability: string }[] | undefined>(
                CAN_METADATA,
                host,
              ) ?? [],
          )
          .filter(({ ability }) => WRITE_ABILITIES.has(ability));
        const isWriteProposal =
          this.reflector.get<boolean | undefined>(
            AI_WRITE_PROPOSAL_METADATA,
            method,
          ) === true;
        if (writes.length > 0 && !isWriteProposal) {
          problems.push(
            `${where}: asks for write ability ${writes.map((w) => w.ability).join(', ')} without @AiWriteProposal() (assistant write tools must require user approval)`,
          );
        }
      }
    }
    if (problems.length > 0) {
      throw new Error(`AI agent functions refused:\n${problems.join('\n')}`);
    }
  }
}
