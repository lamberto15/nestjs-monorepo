import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { AUTOMATION_RULE_LIST } from './automations.lists.js';
import { AutomationRulePolicy } from './automations.policy.js';
import { automationRuleSchema } from './automations.schemas.js';
import { AutomationsService } from './automations.service.js';

export const listAutomationsInput = z.object({
  status: automationRuleSchema.shape.status
    .optional()
    .describe('Filter by rule status.'),
  subject: z
    .string()
    .max(100)
    .optional()
    .describe('Filter by record subject name.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only automation rules tool for the in-app AI assistant. */
@Injectable()
export class AutomationsAgentTools {
  constructor(private readonly automations: AutomationsService) {}

  @AgentFunction({
    name: 'list_automations',
    description:
      'Lists tenant automation rules (same permission as GET /v1/automation-rules).',
    inputSchema: listAutomationsInput,
  })
  @Can(AutomationRulePolicy, 'read')
  async listAutomations(input: z.infer<typeof listAutomationsInput>) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.status) raw.status = input.status;
    if (input.subject) raw.subject = input.subject;
    const query = AUTOMATION_RULE_LIST.schema.parse(raw) as ListQuery;
    return AUTOMATION_RULE_LIST.pick(await this.automations.page(query), query);
  }
}
