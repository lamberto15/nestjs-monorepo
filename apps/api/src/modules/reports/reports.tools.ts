import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { REPORT_LIST } from './reports.lists.js';
import { ReportsService } from './reports.service.js';

const listReportsInput = z.object({
  active: z.boolean().optional().describe('Filter by active status.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only scheduled reports tool for the in-app AI assistant. */
@Injectable()
export class ReportsAgentTools {
  constructor(private readonly reports: ReportsService) {}

  @AgentFunction({
    name: 'list_reports',
    description:
      'Lists your scheduled reports (each caller sees only their own; same as GET /v1/reports).',
    inputSchema: listReportsInput,
  })
  @Can.Anyone() // ReportsService.page() filters to the caller's own reports.
  async listReports(
    input: z.infer<typeof listReportsInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.active !== undefined) raw.active = String(input.active);
    const query = REPORT_LIST.schema.parse(raw) as ListQuery;
    return REPORT_LIST.pick(await this.reports.page(user, query), query);
  }
}
