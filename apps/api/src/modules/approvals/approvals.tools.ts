import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../../iam/auth/principal.js';
import { ApprovalsService } from './approvals.service.js';

const pendingApprovalsInput = z.object({
  assignedToMe: z
    .boolean()
    .optional()
    .describe(
      'Only requests waiting on your decision (including delegations).',
    ),
  requestedByMe: z
    .boolean()
    .optional()
    .describe('Only requests you submitted.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/**
 * Read-only agent function for the in-app AI assistant (discovered via
 * `@nestjs/ai` with no import of `modules/ai`, so either module removes
 * independently). Uses `ApprovalsService.page()`, which enforces the exact
 * same visibility rules as `GET /v1/approvals`.
 */
@Injectable()
export class ApprovalsAgentTools {
  constructor(private readonly approvals: ApprovalsService) {}

  @AgentFunction({
    name: 'list_pending_approvals',
    description:
      'Lists open approval requests visible to you (waiting on your decision, requested by you, or all open requests if you hold Approval.read).',
    inputSchema: pendingApprovalsInput,
  })
  @Can.Anyone() // Filtered in ApprovalsService.page() by what the caller may see.
  async listPendingApprovals(
    input: z.infer<typeof pendingApprovalsInput>,
    _context: unknown,
    @CurrentUser() user: Principal,
  ) {
    const query: Record<string, string> = {
      status: 'pending',
      limit: String(input.limit),
    };
    if (input.assignedToMe) query.assignedToMe = 'true';
    if (input.requestedByMe) query.requestedByMe = 'true';
    return this.approvals.page(user, query);
  }
}
