import type { UIMessage } from 'ai';
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { at, timestamps, uuidPk } from '../../core/database/columns.js';
import {
  tenantReference,
  tenantTable,
} from '../../core/tenancy/tenant-tables.js';

export const AI_RUN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
] as const;
export type AiRunStatus = (typeof AI_RUN_STATUSES)[number];

/**
 * What the AI helper was asked, and what it cost: one row per request, kept
 * as the usage record. It holds no prompt and no output (they carry the
 * record's personal data): the output lives in the queue's result for an
 * hour, and the prompt is built again from the record on the worker. The
 * model id and the prompt-template version are stored so a change of either
 * can be traced to the runs it affects.
 */
export const aiRuns = tenantTable(
  'ai_runs',
  {
    id: uuidPk(),
    /** The record's collection (`notes`): which AiModule.forRecord() serves it. */
    source: text('source').notNull(),
    subject: text('subject').notNull(),
    recordId: uuid('record_id').notNull(),
    /** The task (`summarize`) and the version of its prompt template. */
    task: text('task').notNull(),
    promptVersion: text('prompt_version').notNull(),
    /** The exact model id the provider answered with (null until it did). */
    model: text('model'),
    status: text('status').$type<AiRunStatus>().notNull(),
    /** `user:<id>` or `client:<id>`. */
    requestedBy: text('requested_by').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /** The part of inputTokens served from the provider's prompt cache. */
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    /** Answered from the cache: no tokens were spent. */
    cached: boolean('cached').notNull().default(false),
    /** Why it failed: a code of `ai.errors` in the catalog. */
    error: text('error'),
    ...timestamps(),
  },
  (t) => [
    // The foreign key to tenants: a tenant's delete and export find its rows.
    index('ai_runs_tenant_idx').on(t.tenantId),
    index('ai_runs_requested_by_idx').on(t.requestedBy),
    // One run at a time per record, task and requester.
    uniqueIndex('ai_runs_pending_idx')
      .on(t.tenantId, t.source, t.recordId, t.task, t.requestedBy)
      .where(sql`${t.status} in ('queued', 'running')`),
  ],
);

export type AiRunRow = typeof aiRuns.$inferSelect;

export const AI_MESSAGE_ROLES = ['user', 'assistant'] as const;
export type AiMessageRole = (typeof AI_MESSAGE_ROLES)[number];

/**
 * A persisted in-app AI assistant conversation thread, private to its owner
 * (`owner_key`, e.g. `user:<id>`) inside one tenant. Deleted automatically on
 * retention expiry (AI_THREAD_RETENTION_DAYS) and on GDPR account erasure.
 */
export const aiThreads = tenantTable(
  'ai_threads',
  {
    id: uuidPk(),
    /** `user:<id>` or `client:<id>`. */
    ownerKey: text('owner_key').notNull(),
    /** Short human-readable title, auto-derived from the first user prompt or renamed. */
    title: text('title').notNull().default(''),
    lastMessageAt: at('last_message_at').notNull().defaultNow(),
    ...timestamps(),
  },
  (t) => [
    index('ai_threads_tenant_idx').on(t.tenantId),
    index('ai_threads_owner_active_idx').on(
      t.tenantId,
      t.ownerKey,
      t.lastMessageAt,
      t.id,
    ),
  ],
  { referenced: true },
);

export type AiThreadRow = typeof aiThreads.$inferSelect;

/**
 * One persisted turn inside an `ai_threads` conversation, stored in canonical
 * AI SDK `UIMessage.parts` format so `useChat()` hydrates tool calls, outputs,
 * and assistant prose without a lossy translation layer.
 */
export const aiMessages = tenantTable(
  'ai_messages',
  {
    id: uuidPk(),
    threadId: uuid('thread_id').notNull(),
    role: text('role').$type<AiMessageRole>().notNull(),
    parts: jsonb('parts').$type<UIMessage['parts']>().notNull(),
    /** The provider model id that produced this message (null for user turns). */
    model: text('model'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    tenantReference(
      'ai_messages_thread_fk',
      [t.tenantId, t.threadId],
      [aiThreads.tenantId, aiThreads.id],
      'cascade',
    ),
    index('ai_messages_tenant_idx').on(t.tenantId),
    index('ai_messages_thread_idx').on(t.tenantId, t.threadId, t.id),
  ],
);

export type AiMessageRow = typeof aiMessages.$inferSelect;

export const AI_ACTION_STATUSES = [
  'pending',
  'executed',
  'denied',
  'failed',
] as const;
export type AiActionStatus = (typeof AI_ACTION_STATUSES)[number];

/**
 * A proposed write action queued by the AI assistant for explicit human
 * approval (`POST /v1/ai/actions/:id/approve` or `/deny`). Never executed
 * directly by the model: expires after 15 minutes, private to `owner_key`
 * inside one tenant, and re-authorized at execution time.
 */
export const aiActions = tenantTable(
  'ai_actions',
  {
    id: uuidPk(),
    /** `user:<id>` or `client:<id>`. */
    ownerKey: text('owner_key').notNull(),
    /** Action discriminator, e.g. `settings.update`, `record.create`. */
    action: text('action').notNull(),
    /** Short human-readable summary shown in the confirmation card. */
    summary: text('summary').notNull(),
    /** Exact validated parameters that will be executed on approval. */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: text('status').$type<AiActionStatus>().notNull().default('pending'),
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    decidedAt: at('decided_at'),
    expiresAt: at('expires_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    index('ai_actions_tenant_idx').on(t.tenantId),
    index('ai_actions_owner_idx').on(t.tenantId, t.ownerKey, t.id),
  ],
);

export type AiActionRow = typeof aiActions.$inferSelect;
