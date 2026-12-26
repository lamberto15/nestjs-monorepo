import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { AuthorizationService, Can } from '@nestjs/authorization';
import { BadRequestException, Injectable, type Type } from '@nestjs/common';
import { z } from 'zod';
import { etagOf } from '../../core/http/etag.js';
import type { List } from '../../core/http/list-query.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { recordTableOf } from '../records/record-relations.js';
import { recordList } from '../records/record.list.js';
import { assertWritableFields } from '../records/record.routes.js';
import type { RecordDeclaration } from '../records/record.js';
import { Records } from '../records/records.service.js';
import { AiActionsService } from './ai-actions.service.js';
import { AiWriteProposal } from './ai.tools.js';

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
 * Record tools registered by `AiModule.forRecord(RECORD)`, decoupled from
 * `McpModule`: read-only `<path>_list` / `<path>_get`, plus human-in-the-loop
 * write proposal tools `<path>_propose_create`, `<path>_propose_update`, and
 * `<path>_propose_delete` (never mutate until the user clicks Approve).
 */
export function aiRecordTools(record: RecordDeclaration): Type {
  const list = recordList(record, recordTableOf(record));
  const listSchema = listInput(list);
  const idInput = z.object({
    id: z.uuid().describe(`The ${record.noun}'s id.`),
  });
  const createInput = z.object({
    data: z
      .record(z.string(), z.unknown())
      .describe(`Fields for the new ${record.noun}.`),
  });
  const updateInput = z.object({
    id: z.uuid().describe(`The ${record.noun}'s id.`),
    changes: z
      .record(z.string(), z.unknown())
      .describe('Only the fields to change.'),
  });
  const route = `/v1/${record.path}`;

  @Injectable()
  class RecordAgentTools {
    constructor(
      private readonly records: Records,
      private readonly authorization: AuthorizationService,
      private readonly access: AccessService,
      private readonly actions: AiActionsService,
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

    @AgentFunction({
      name: `${record.path}_propose_create`,
      description: `Proposes creating a new ${record.noun} and displays an Approve/Deny confirmation card to the user. Does NOT create the record until the user clicks Approve.`,
      inputSchema: createInput,
    })
    @AiWriteProposal()
    @Can.Anyone() // Checked below with feature.policy ('create') and field permissions.
    async proposeCreate(
      input: z.infer<typeof createInput>,
      _context: unknown,
      @CurrentUser() user: RequestPrincipal,
    ) {
      const { feature } = this.registration;
      await this.authorization.authorize(feature.policy, 'create', user);
      const result = feature.schemas.create.safeParse(input.data);
      if (!result.success) {
        throw new BadRequestException({
          code: 'validation_failed',
          message: result.error.issues
            .map((i) => `${i.path.join('.') || 'data'}: ${i.message}`)
            .join('; '),
        });
      }
      const parsed = result.data as Record<string, unknown>;
      await assertWritableFields(this.access, user, 'create', record, parsed);
      return this.actions.propose(user, {
        action: 'record.create',
        summary: `Create ${record.noun}`,
        payload: { subject: record.subject, data: parsed },
      });
    }

    @AgentFunction({
      name: `${record.path}_propose_update`,
      description: `Proposes updating an existing ${record.noun} by id and displays an Approve/Deny confirmation card to the user. Does NOT modify the record until the user clicks Approve.`,
      inputSchema: updateInput,
    })
    @AiWriteProposal()
    @Can.Anyone() // Checked below on the target row and writable fields.
    async proposeUpdate(
      input: z.infer<typeof updateInput>,
      _context: unknown,
      @CurrentUser() user: RequestPrincipal,
    ) {
      const { store, presenter, feature } = this.registration;
      const current = await store.findOne(input.id, { visibleTo: user });
      await this.authorization.authorize(
        feature.policy,
        'update',
        user,
        current,
      );
      const result = feature.schemas.update.safeParse(input.changes);
      if (!result.success) {
        throw new BadRequestException({
          code: 'validation_failed',
          message: result.error.issues
            .map((i) => `${i.path.join('.') || 'changes'}: ${i.message}`)
            .join('; '),
        });
      }
      const parsed = result.data as Record<string, unknown>;
      await assertWritableFields(
        this.access,
        user,
        'update',
        record,
        parsed,
        current,
      );
      return this.actions.propose(user, {
        action: 'record.update',
        summary: `Update ${record.noun} ${input.id}`,
        payload: {
          subject: record.subject,
          id: input.id,
          changes: parsed,
          // Approved later: refused (412) if the record changed meanwhile.
          ifMatch: etagOf(await presenter.one(user, current)),
        },
      });
    }

    @AgentFunction({
      name: `${record.path}_propose_delete`,
      description: `Proposes deleting a ${record.noun} by id and displays an Approve/Deny confirmation card to the user. Does NOT delete the record until the user clicks Approve.`,
      inputSchema: idInput,
    })
    @AiWriteProposal()
    @Can.Anyone() // Checked below on the target row.
    async proposeDelete(
      input: z.infer<typeof idInput>,
      _context: unknown,
      @CurrentUser() user: RequestPrincipal,
    ) {
      const { store, presenter, feature } = this.registration;
      const current = await store.findOne(input.id, { visibleTo: user });
      await this.authorization.authorize(
        feature.policy,
        'delete',
        user,
        current,
      );
      return this.actions.propose(user, {
        action: 'record.delete',
        summary: `Delete ${record.noun} ${input.id}`,
        payload: {
          subject: record.subject,
          id: input.id,
          ifMatch: etagOf(await presenter.one(user, current)),
        },
      });
    }
  }

  Object.defineProperty(RecordAgentTools, 'name', {
    value: `${record.subject}AiTools`,
  });
  return RecordAgentTools;
}
