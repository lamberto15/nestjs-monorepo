import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { SettingsService } from '../settings/settings.service.js';
import { FORM_LIST } from './forms.list.js';
import { FormsService } from './forms.service.js';
import { FORMS_ENABLED } from './forms.settings.js';
import { FORM_STATUSES } from './forms.tables.js';

export const listFormsInput = z.object({
  status: z.enum(FORM_STATUSES).optional().describe('Filter by form status.'),
  nameContains: z
    .string()
    .max(200)
    .optional()
    .describe('Case-insensitive substring match on form name.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only forms tool for the in-app AI assistant. */
@Injectable()
export class FormsAgentTools {
  constructor(
    private readonly forms: FormsService,
    private readonly settings: SettingsService,
  ) {}

  @AgentFunction({
    name: 'list_forms',
    description:
      'Lists runtime forms visible to the caller (editors see all forms; others see published active forms; same as GET /v1/forms).',
    inputSchema: listFormsInput,
  })
  @Can.Anyone() // Checked by FormsService.page() and forms.enabled flag.
  async listForms(
    input: z.infer<typeof listFormsInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    if (!(await this.settings.get(FORMS_ENABLED, user))) {
      return { enabled: false, items: [] };
    }
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.status) raw.status = input.status;
    if (input.nameContains) raw['name.contains'] = input.nameContains;
    const query = FORM_LIST.schema.parse(raw) as ListQuery;
    return FORM_LIST.pick(await this.forms.page(user, query), query);
  }
}
