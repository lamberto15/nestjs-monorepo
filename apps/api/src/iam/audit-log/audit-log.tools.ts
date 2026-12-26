import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { AUDIT_LIST, SIGN_IN_LIST } from './audit.lists.js';
import { AuditPolicy } from './audit.policy.js';
import { AuditLogService } from './audit-log.service.js';

const listAuditLogInput = z.object({
  action: z
    .string()
    .max(100)
    .optional()
    .describe(
      'Exact audit action (e.g. role.created, ai.chat, setting.updated).',
    ),
  actionStartsWith: z
    .string()
    .max(100)
    .optional()
    .describe('Prefix match on audit action (e.g. "role.", "ai.", "user.").'),
  actorLabel: z
    .string()
    .max(200)
    .optional()
    .describe('Substring match on actor name or email.'),
  targetType: z
    .string()
    .max(100)
    .optional()
    .describe('Exact target type (e.g. role, user, setting, ai_chat).'),
  limit: z.number().int().min(1).max(50).default(20),
});

const listSignInsInput = z.object({
  result: z
    .enum(['success', 'failure'])
    .optional()
    .describe('Filter by sign-in outcome: success or failure.'),
  method: z
    .string()
    .max(100)
    .optional()
    .describe('Exact sign-in method (e.g. password, passkey, magic_link).'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only audit and sign-in log tools for the in-app AI assistant. */
@Injectable()
export class AuditLogAgentTools {
  constructor(private readonly log: AuditLogService) {}

  @AgentFunction({
    name: 'list_audit_log',
    description:
      'Lists recent audit log entries in the current tenant, newest first (same permission as GET /v1/access/audit).',
    inputSchema: listAuditLogInput,
  })
  @Can(AuditPolicy, 'readAudit')
  async listAuditLog(input: z.infer<typeof listAuditLogInput>) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.action) raw.action = input.action;
    if (input.actionStartsWith)
      raw['action.startsWith'] = input.actionStartsWith;
    if (input.actorLabel) raw['actorLabel.contains'] = input.actorLabel;
    if (input.targetType) raw.targetType = input.targetType;
    return this.log.entries(AUDIT_LIST.schema.parse(raw) as ListQuery);
  }

  @AgentFunction({
    name: 'list_sign_ins',
    description:
      'Lists recent member sign-in attempts (successes and failures) in the current tenant, newest first (same permission as GET /v1/access/sign-ins).',
    inputSchema: listSignInsInput,
  })
  @Can(AuditPolicy, 'readAudit')
  async listSignIns(input: z.infer<typeof listSignInsInput>) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.result) raw.result = input.result;
    if (input.method) raw.method = input.method;
    return this.log.signIns(SIGN_IN_LIST.schema.parse(raw) as ListQuery);
  }
}
