import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { ListQuery } from '../../core/http/list-query.js';
import { TAG_LIST } from './tags.list.js';
import { TagsService } from './tags.service.js';

const listTagsInput = z.object({
  subject: z
    .string()
    .max(100)
    .optional()
    .describe('Filter by record subject name.'),
  nameContains: z
    .string()
    .max(100)
    .optional()
    .describe('Case-insensitive substring match on tag name.'),
  limit: z.number().int().min(1).max(50).default(20),
});

/** Read-only tags tool for the in-app AI assistant. */
@Injectable()
export class TagsAgentTools {
  constructor(private readonly tags: TagsService) {}

  @AgentFunction({
    name: 'list_tags',
    description:
      'Lists tags defined in the current tenant (same as GET /v1/tags).',
    inputSchema: listTagsInput,
  })
  @Can.Anyone()
  async listTags(input: z.infer<typeof listTagsInput>) {
    const raw: Record<string, string> = { limit: String(input.limit) };
    if (input.subject) raw.subject = input.subject;
    if (input.nameContains) raw['name.contains'] = input.nameContains;
    const query = TAG_LIST.schema.parse(raw) as ListQuery;
    return TAG_LIST.pick(await this.tags.list(query), query);
  }
}
