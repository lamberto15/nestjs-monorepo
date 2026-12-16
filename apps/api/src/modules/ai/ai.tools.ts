import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { z } from 'zod';
import { AccessPolicy } from '../../iam/access/access.policy.js';
import { PermissionCatalog } from '../../iam/access/permission-catalog.js';
import { RolesService } from '../../iam/access/roles.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { SettingsService } from '../settings/settings.service.js';

/**
 * Metadata keys of `@nestjs/ai` and `@nestjs/authorization`, checked at boot
 * by `AiToolChecks`. Neither package exports these keys publicly;
 * `ai.tools.spec.ts` checks them against what the installed decorators write,
 * so an upgrade that renames one fails there.
 */
export const AGENT_FUNCTION_METADATA = 'nestjs:ai:agent-function';
export const CAN_METADATA = 'authorization:can';
export const CAN_ANYONE_METADATA = 'authorization:can-anyone';

/** Write abilities rejected on Phase 1 read-only assistant tools (mirrors McpToolChecks). */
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

/**
 * Built-in read-only admin & workspace introspection tools for the in-app AI
 * assistant. Every tool executes as `@CurrentUser()` inside the caller's
 * tenant with the same `@Can()` policies and filtering as the HTTP routes.
 */
@Injectable()
export class AiAssistantTools {
  constructor(
    private readonly catalog: PermissionCatalog,
    private readonly roles: RolesService,
    private readonly settings: SettingsService,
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
        if (writes.length > 0) {
          problems.push(
            `${where}: asks for write ability ${writes.map((w) => w.ability).join(', ')} (assistant tools must be read-only)`,
          );
        }
      }
    }
    if (problems.length > 0) {
      throw new Error(`AI agent functions refused:\n${problems.join('\n')}`);
    }
  }
}
