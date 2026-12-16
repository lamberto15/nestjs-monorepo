import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { ListsService } from './lists.service.js';

const describeListInput = z.object({
  subject: z
    .string()
    .min(1)
    .max(100)
    .describe('The kind of record, as permissions name it: Invoice, User.'),
});

/** Read-only list-metadata tool for the in-app AI assistant. */
@Injectable()
export class ListsAgentTools {
  constructor(private readonly lists: ListsService) {}

  @AgentFunction({
    name: 'describe_list',
    description:
      "How a kind of record's list may be queried: its fields, the filters and operators each takes, the sorts, whether it searches (q), and the views. The <path>_list tool takes these as its arguments. Fields your permissions hide are left out.",
    inputSchema: describeListInput,
  })
  @Can.Anyone() // Checked by ListsService.describeFor() on the subject (as GET /v1/lists/{subject}).
  describeList(
    { subject }: z.infer<typeof describeListInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return this.lists.describeFor(user, subject);
  }
}
