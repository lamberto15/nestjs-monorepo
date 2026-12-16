import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { SearchService } from './search.service.js';

const searchInput = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Words match anywhere; "quoted words" as a phrase; -word excludes; or between words.',
    ),
  subject: z
    .string()
    .max(100)
    .optional()
    .describe('Only this kind of record (e.g. Invoice); default: every kind.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only global search tool for the in-app AI assistant. */
@Injectable()
export class SearchAgentTools {
  constructor(private readonly searches: SearchService) {}

  @AgentFunction({
    name: 'search',
    description:
      'Searches every kind of record you may read, as GET /v1/search: best matches first, across kinds, each hit its subject and id (the <path>_get tool reads it), a title and a snippet with the matches in <b>…</b>.',
    inputSchema: searchInput,
  })
  @Can.Anyone() // Each record filters by what the caller may read.
  async search(
    { q, subject, limit }: z.infer<typeof searchInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return { items: await this.searches.search(user, q, { subject, limit }) };
  }
}
