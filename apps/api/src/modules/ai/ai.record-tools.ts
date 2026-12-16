import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { AuthorizationService, Can } from '@nestjs/authorization';
import { Injectable, type Type } from '@nestjs/common';
import { z } from 'zod';
import { etagOf } from '../../core/http/etag.js';
import type { List } from '../../core/http/list-query.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { recordTableOf } from '../records/record-relations.js';
import { recordList } from '../records/record.list.js';
import type { RecordDeclaration } from '../records/record.js';
import { Records } from '../records/records.service.js';

const scalar = z.union([z.string(), z.number(), z.boolean()]);

function listInput(list: List) {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, schema] of Object.entries(list.shape)) {
    if (key === 'lang') continue;
    const value =
      key === 'filter'
        ? z.union([z.string(), z.record(z.string(), z.unknown())])
        : scalar;
    shape[key] = value
      .optional()
      .describe(schema.description ?? `?${key}= of the list route.`);
  }
  return z.looseObject(shape);
}

const queryOf = (input: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(input as Record<string, z.infer<typeof scalar> | object>)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        typeof value === 'object' ? JSON.stringify(value) : String(value),
      ]),
  );

/**
 * Read-only record tools (`<path>_list`, `<path>_get`) registered by
 * `AiModule.forRecord(RECORD)`, decoupled from `McpModule` so removing MCP
 * leaves the in-app assistant with full read-only record access.
 */
export function aiRecordTools(record: RecordDeclaration): Type {
  const list = recordList(record, recordTableOf(record));
  const listSchema = listInput(list);
  const idInput = z.object({
    id: z.uuid().describe(`The ${record.noun}'s id.`),
  });
  const route = `/v1/${record.path}`;

  @Injectable()
  class RecordAgentTools {
    constructor(
      private readonly records: Records,
      private readonly authorization: AuthorizationService,
    ) {}

    private get registration() {
      return this.records.of(record.subject);
    }

    @AgentFunction({
      name: `${record.path}_list`,
      description: `The ${record.noun} records you may read, newest first, a page at a time ({ items, nextCursor }): every argument is a query parameter of GET ${route}, filters, sort, search (q), fields, deleted. describe_list tells the filters and their operators.`,
      inputSchema: listSchema,
    })
    @Can.Anyone() // Filtered in the query by what the caller may read.
    async list(
      input: Record<string, unknown>,
      _context: unknown,
      @CurrentUser() user: RequestPrincipal,
    ) {
      const { store, presenter } = this.registration;
      const { list, query } = await presenter.query(user, queryOf(input));
      const page = await store.findPage(user, list, query);
      return presenter.page(user, page, { list, query });
    }

    @AgentFunction({
      name: `${record.path}_get`,
      description: `One ${record.noun} by its id, as GET ${route}/{id} answers it: { etag, record }.`,
      inputSchema: idInput,
    })
    @Can.Anyone() // Checked below on the record itself.
    async get(
      input: z.infer<typeof idInput>,
      _context: unknown,
      @CurrentUser() user: RequestPrincipal,
    ) {
      const { store, presenter, feature } = this.registration;
      const row = await store.findOne(input.id, { visibleTo: user });
      await this.authorization.authorize(feature.policy, 'read', user, row);
      const shown = await presenter.one(user, row);
      return { etag: etagOf(shown), record: shown };
    }
  }

  Object.defineProperty(RecordAgentTools, 'name', {
    value: `${record.subject}AiTools`,
  });
  return RecordAgentTools;
}
