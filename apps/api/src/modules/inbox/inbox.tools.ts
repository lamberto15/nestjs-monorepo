import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../../iam/auth/principal.js';
import { inboxQuerySchema } from './inbox.schemas.js';
import { InboxService } from './inbox.service.js';

const listInboxInput = z.object({
  source: z
    .string()
    .max(100)
    .optional()
    .describe('Optional inbox source filter (e.g. approvals, mentions).'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only work inbox tool for the in-app AI assistant. */
@Injectable()
export class InboxAgentTools {
  constructor(private readonly inbox: InboxService) {}

  @AgentFunction({
    name: 'list_inbox',
    description:
      'Lists items currently waiting in your work inbox (approvals to decide, unread mentions, etc.; same as GET /v1/inbox).',
    inputSchema: listInboxInput,
  })
  @Can.Anyone() // Each inbox source returns only items belonging to the caller.
  async listInbox(
    input: z.infer<typeof listInboxInput>,
    _context: unknown,
    @CurrentUser() user: Principal,
  ) {
    const query = inboxQuerySchema.parse({
      limit: String(input.limit),
      ...(input.source && { source: input.source }),
    });
    return this.inbox.page(user, query);
  }
}
