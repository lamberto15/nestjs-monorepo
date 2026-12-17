import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthorizationService } from '@nestjs/authorization';
import { ModuleRef } from '@nestjs/core';
import { t } from '@nestjs/i18n';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { etagOf } from '../../core/http/etag.js';
import { AccessPolicy } from '../../iam/access/access.policy.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { PermissionInput } from '../../iam/access/permissions.js';
import { RolesService } from '../../iam/access/roles.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  type Principal,
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';
import { InvitationsService } from '../../iam/invitations/invitations.service.js';
import { recordValues } from '../records/record.js';
import { assertWritableFields } from '../records/record.routes.js';
import { Records } from '../records/records.service.js';
import { SettingsPolicy } from '../settings/settings.policy.js';
import { SettingsService } from '../settings/settings.service.js';
import type { SettingScope } from '../settings/settings.types.js';
import { AiActionsRepository } from './ai-actions.repository.js';
import type { AiActionView } from './ai.schemas.js';
import type { AiActionRow } from './ai.tables.js';

/** How long a proposed write action waits for user approval (15 minutes). */
const ACTION_TTL_MS = 15 * 60 * 1000;

export type AiActionKind =
  | 'settings.update'
  | 'invitations.create'
  | 'roles.create'
  | 'record.create'
  | 'record.update'
  | 'record.delete';

export interface ProposedAction {
  status: 'approval_required';
  actionId: string;
  action: AiActionKind;
  summary: string;
  payload: Record<string, unknown>;
  expiresAt: string;
}

/**
 * Human-in-the-loop write proposal engine for the in-app AI assistant.
 *
 * Agent tools call `propose()` — which stores a 15-minute pending row and
 * mutates nothing. Only the authenticated user clicking Approve on the HTTP
 * endpoint (`POST /v1/ai/actions/:id/approve`) triggers execution, after
 * atomic single-use claiming and live `@Can()` re-authorization.
 */
@Injectable()
export class AiActionsService {
  constructor(
    private readonly repository: AiActionsRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    private readonly audit: AuditService,
    private readonly authorization: AuthorizationService,
    private readonly access: AccessService,
    private readonly settings: SettingsService,
    private readonly roles: RolesService,
    private readonly records: Records,
    private readonly moduleRef: ModuleRef,
  ) {}

  async propose(
    principal: RequestPrincipal,
    input: {
      action: AiActionKind;
      summary: string;
      payload: Record<string, unknown>;
    },
  ): Promise<ProposedAction> {
    const expiresAt = new Date(Date.now() + ACTION_TTL_MS);
    const row = await this.repository.insert({
      ownerKey: principalKey(principal),
      action: input.action,
      summary: input.summary,
      payload: input.payload,
      status: 'pending',
      expiresAt,
    });
    return {
      status: 'approval_required',
      actionId: row.id,
      action: input.action,
      summary: row.summary,
      payload: row.payload,
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  async get(principal: Principal, id: string): Promise<AiActionView> {
    const row = await this.repository.findById(id, principalKey(principal));
    if (!row) {
      throw new NotFoundException(t('ai.actionNotFound'));
    }
    return actionView(row);
  }

  async deny(
    principal: Principal,
    id: string,
    ip?: string,
  ): Promise<AiActionView> {
    const ownerKey = principalKey(principal);
    const now = new Date();
    const claimed = await this.claimOrThrow(id, ownerKey, now);
    const updated = await this.txHost.withTransaction(async () => {
      const done = await this.repository.finish(
        claimed.id,
        ownerKey,
        'denied',
        null,
        now,
      );
      await this.audit.record(principal, {
        action: 'ai.actionDenied',
        targetType: 'ai_action',
        targetId: claimed.id,
        details: { proposedAction: claimed.action },
        ip,
      });
      return done!;
    });
    return actionView(updated);
  }

  async approve(
    principal: RequestPrincipal,
    id: string,
    ip?: string,
  ): Promise<AiActionView> {
    const ownerKey = principalKey(principal);
    const now = new Date();
    const claimed = await this.claimOrThrow(id, ownerKey, now);

    let result: Record<string, unknown>;
    try {
      result = await this.execute(principal, claimed, ip);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Action execution failed.';
      await this.txHost
        .withTransaction(async () => {
          await this.repository.finish(
            claimed.id,
            ownerKey,
            'failed',
            { error: message },
            now,
          );
          await this.audit.record(principal, {
            action: 'ai.actionFailed',
            targetType: 'ai_action',
            targetId: claimed.id,
            details: { proposedAction: claimed.action, error: message },
            ip,
          });
        })
        .catch(() => undefined);
      throw error;
    }

    const updated = await this.txHost.withTransaction(async () => {
      const done = await this.repository.finish(
        claimed.id,
        ownerKey,
        'executed',
        result,
        now,
      );
      await this.audit.record(principal, {
        action: 'ai.actionApproved',
        targetType: 'ai_action',
        targetId: claimed.id,
        details: { proposedAction: claimed.action },
        ip,
      });
      return done!;
    });
    return actionView(updated);
  }

  private async claimOrThrow(
    id: string,
    ownerKey: string,
    now: Date,
  ): Promise<AiActionRow> {
    const claimed = await this.repository.claimPending(id, ownerKey, now);
    if (claimed) return claimed;
    const existing = await this.repository.findById(id, ownerKey);
    if (!existing) {
      throw new NotFoundException(t('ai.actionNotFound'));
    }
    if (existing.status !== 'pending' || existing.decidedAt !== null) {
      throw new ConflictException({
        code: 'ai_action_decided',
        message: t('ai.actionDecided'),
      });
    }
    throw new GoneException({
      code: 'ai_action_expired',
      message: t('ai.actionExpired'),
    });
  }

  private async execute(
    principal: RequestPrincipal,
    row: AiActionRow,
    ip?: string,
  ): Promise<Record<string, unknown>> {
    const p = row.payload;
    switch (row.action as AiActionKind) {
      case 'settings.update': {
        await this.authorization.authorize(SettingsPolicy, 'update', principal);
        const key = String(p.key);
        const scope = (p.scope ?? 'tenant') as SettingScope;
        const scopeId = typeof p.scopeId === 'string' ? p.scopeId : undefined;
        await this.settings.set(
          principal,
          key,
          { value: p.value, scope, ...(scopeId && { scopeId }) },
          ip,
        );
        return { key, scope, updated: true };
      }

      case 'invitations.create': {
        await this.authorization.authorize(
          AccessPolicy,
          'manageUsers',
          principal,
        );
        let invitations: InvitationsService | undefined;
        try {
          invitations = this.moduleRef.get(InvitationsService, {
            strict: false,
          });
        } catch {
          invitations = undefined;
        }
        if (!invitations) {
          throw new ServiceUnavailableException(t('ai.actionUnavailable'));
        }
        const created = await invitations.create(
          {
            email: String(p.email),
            ...(typeof p.name === 'string' && { name: p.name }),
            roleIds: Array.isArray(p.roleIds) ? (p.roleIds as string[]) : [],
            ...(Array.isArray(p.unitIds) && {
              unitIds: p.unitIds as string[],
            }),
          },
          principal,
          true,
        );
        return {
          id: created.invitation.id,
          email: created.invitation.email,
          status: 'sent',
        };
      }

      case 'roles.create': {
        await this.authorization.authorize(
          AccessPolicy,
          'manageRoles',
          principal,
        );
        if (principal.kind !== 'user') {
          throw new ForbiddenException(t('ai.actionUserOnly'));
        }
        const created = await this.roles.create(
          principal,
          {
            name: String(p.name),
            ...(typeof p.description === 'string' && {
              description: p.description,
            }),
            permissions: (p.permissions ?? []) as PermissionInput[],
          },
          ip,
        );
        return { id: created.id, name: String(p.name) };
      }

      case 'record.create': {
        const subject = String(p.subject);
        const data = (p.data ?? {}) as Record<string, unknown>;
        const { store, presenter, feature, declaration } =
          this.records.of(subject);
        await this.authorization.authorize(feature.policy, 'create', principal);
        await assertWritableFields(
          this.access,
          principal,
          'create',
          declaration,
          data,
        );
        const created = (await store.create(
          principal,
          recordValues(declaration, data),
          { input: data },
        )) as Record<string, unknown>;
        const shown = await presenter.one(principal, created);
        return { etag: etagOf(shown), record: shown };
      }

      case 'record.update': {
        const subject = String(p.subject);
        const recordId = String(p.id);
        const changes = (p.changes ?? {}) as Record<string, unknown>;
        const { store, presenter, feature, declaration } =
          this.records.of(subject);
        await store.findOne(recordId, { visibleTo: principal });
        const updated = (await store.update(
          principal,
          recordId,
          recordValues(declaration, changes),
          {
            check: async (current) => {
              await this.authorization.authorize(
                feature.policy,
                'update',
                principal,
                current,
              );
              await assertWritableFields(
                this.access,
                principal,
                'update',
                declaration,
                changes,
                current,
              );
            },
            input: changes,
          },
        )) as Record<string, unknown>;
        const shown = await presenter.one(principal, updated);
        return { etag: etagOf(shown), record: shown };
      }

      case 'record.delete': {
        const subject = String(p.subject);
        const recordId = String(p.id);
        const { store, feature } = this.records.of(subject);
        await store.findOne(recordId, { visibleTo: principal });
        await store.delete(principal, recordId, {
          check: async (current) => {
            await this.authorization.authorize(
              feature.policy,
              'delete',
              principal,
              current,
            );
          },
        });
        return { id: recordId, deleted: true };
      }

      default:
        throw new BadRequestException(t('ai.actionNotFound'));
    }
  }
}

const actionView = (row: AiActionRow): AiActionView => {
  const expired =
    row.status === 'pending' && row.expiresAt.getTime() <= Date.now();
  return {
    id: row.id,
    action: row.action,
    summary: row.summary,
    payload: row.payload,
    status: expired ? 'expired' : row.status,
    result: row.result ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
};
