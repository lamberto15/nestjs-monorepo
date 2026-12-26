import { z } from 'zod';
import { JSON_BODY_LIMIT } from '../../core/http/body-limit.js';
import {
  AI_ACTION_STATUSES,
  AI_MESSAGE_ROLES,
  AI_RUN_STATUSES,
} from './ai.tables.js';
import { AI_TASK_NAMES } from './ai.tasks.js';

export const aiRequestSchema = z.object({
  source: z
    .string()
    .min(1)
    .max(100)
    .meta({ example: 'notes' })
    .describe(
      'The kind of record: the collection path of a record that imports AiModule.forRecord() (`notes`).',
    ),
  recordId: z.uuid(),
  task: z
    .enum(AI_TASK_NAMES)
    .describe('`summarize` or `classify`; each has its own answer shape.'),
});
export type AiRequest = z.infer<typeof aiRequestSchema>;

/** A run handed to the workers: follow it at GET /v1/ai/runs/{id}. */
export const aiQueuedSchema = z.object({
  id: z.uuid(),
  status: z.literal('queued'),
});

export const aiRunSchema = z.object({
  id: z.uuid(),
  source: z.string(),
  subject: z.string(),
  recordId: z.uuid(),
  task: z.string(),
  promptVersion: z.string().meta({ example: 'v1' }),
  model: z
    .string()
    .nullable()
    .describe('The model id that answered (null until it did).'),
  status: z
    .enum(AI_RUN_STATUSES)
    .describe('queued → running → completed, or failed (then `error`).'),
  output: z
    .record(z.string(), z.unknown())
    .nullable()
    .describe(
      "Once completed: the task's answer, validated against its schema. Kept for an hour; null after that (ask again).",
    ),
  inputTokens: z.int(),
  outputTokens: z.int(),
  cachedInputTokens: z.int(),
  cached: z.boolean(),
  error: z
    .string()
    .nullable()
    .describe('Why it failed, written for people (in the request’s language).'),
  errorCode: z
    .string()
    .nullable()
    .describe(
      'Why it failed, as a code: `invalid`, `rejected`, `unavailable`…',
    ),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type AiRunView = z.infer<typeof aiRunSchema>;

const ALLOWED_FILE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
] as const;

/** What the files of one chat message may weigh in all; the web app reads it at GET /v1/ai/usage. */
export const CHAT_FILES_MAX_BYTES = 4 * 1024 * 1024;

/** A chat request's body: its files in base64 (4 characters for 3 bytes), and the usual room for the rest. */
export const CHAT_BODY_LIMIT =
  Math.ceil((CHAT_FILES_MAX_BYTES * 4) / 3) + JSON_BODY_LIMIT;

/** The bytes a base64 data URL stands for. */
export const dataUrlBytes = (url: string) =>
  Buffer.byteLength(url.slice(url.indexOf(',') + 1), 'base64');

const aiStoredPartSchema = z
  .object({
    type: z.string().min(1).max(64),
    text: z.string().optional(),
    mediaType: z.string().optional(),
    filename: z.string().optional(),
    url: z.string().optional(),
  })
  .loose();

const aiChatPartSchema = z
  .object({
    type: z.string().min(1).max(64),
    text: z.string().max(20_000).optional(),
    mediaType: z.enum(ALLOWED_FILE_MEDIA_TYPES).optional(),
    filename: z.string().max(255).optional(),
    url: z.string().optional(),
  })
  .loose()
  .refine(
    (part) =>
      part.type !== 'file' ||
      (typeof part.mediaType === 'string' &&
        typeof part.url === 'string' &&
        part.url.startsWith(`data:${part.mediaType};base64,`)),
    {
      message:
        'File parts must include an allowed mediaType and a matching base64 data URL.',
    },
  );

const aiChatMessageSchema = z
  .object({
    id: z.string().max(128).optional(),
    role: z.enum(['user', 'assistant']),
    parts: z.array(aiChatPartSchema).max(50).optional(),
    content: z.string().max(20_000).optional(),
  })
  .refine(
    (msg) => (msg.parts && msg.parts.length > 0) || msg.content !== undefined,
    { message: 'Each message must include parts or content.' },
  )
  .refine(
    (msg) => (msg.parts?.filter((p) => p.type === 'file').length ?? 0) <= 3,
    { message: 'At most 3 file attachments per message.' },
  )
  .refine(
    (msg) =>
      (msg.parts ?? []).reduce(
        (sum, p) => sum + (p.type === 'file' ? dataUrlBytes(p.url ?? '') : 0),
        0,
      ) <= CHAT_FILES_MAX_BYTES,
    {
      message: `At most ${CHAT_FILES_MAX_BYTES / 1024 / 1024} MB of file attachments per message, in all.`,
    },
  );

export const AI_MODEL_TIERS = ['default', 'cheap'] as const;

/** Conversation turns sent to `POST /v1/ai/chat` (AI SDK UIMessage format). */
export const aiChatRequestSchema = z.object({
  id: z.string().max(128).optional(),
  threadId: z
    .uuid()
    .optional()
    .describe(
      'Optional persisted thread id. When set, conversation history is loaded from the server and the new turn is saved atomically.',
    ),
  model: z
    .enum(AI_MODEL_TIERS)
    .default('default')
    .describe(
      'Server-configured model tier: `default` (AI_MODEL) or `cheap` (AI_MODEL_CHEAP).',
    ),
  messages: z.array(aiChatMessageSchema).min(1).max(50),
  trigger: z.string().max(64).optional(),
  messageId: z.string().max(128).optional(),
});
export type AiChatRequest = z.infer<typeof aiChatRequestSchema>;

export const aiUsageSchema = z.object({
  provider: z.string(),
  models: z.object({
    default: z.string(),
    cheap: z.string(),
  }),
  maxFileBytes: z
    .int()
    .describe('What the files of one chat message may weigh in all, in bytes.'),
  quota: z.object({
    key: z.string(),
    used: z.int(),
    limit: z.int().nullable(),
    resetsAt: z.iso.datetime(),
  }),
});
export type AiUsageView = z.infer<typeof aiUsageSchema>;

export const aiThreadRewindSchema = z.object({
  messageId: z
    .uuid()
    .describe(
      'The last message to keep; every message after it in the thread is permanently removed.',
    ),
});
export type AiThreadRewind = z.infer<typeof aiThreadRewindSchema>;

export const aiThreadCreateSchema = z.object({
  title: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe(
      'Optional title. When omitted, derived automatically from the first user message.',
    ),
});
export type AiThreadCreate = z.infer<typeof aiThreadCreateSchema>;

export const aiThreadUpdateSchema = z.object({
  title: z.string().trim().min(1).max(120),
});
export type AiThreadUpdate = z.infer<typeof aiThreadUpdateSchema>;

export const aiThreadListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('`nextCursor` from the previous page.'),
});
export type AiThreadListQuery = z.infer<typeof aiThreadListQuerySchema>;

export const aiThreadSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  lastMessageAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type AiThreadView = z.infer<typeof aiThreadSchema>;

export const aiThreadPageSchema = z.object({
  items: z.array(aiThreadSchema),
  nextCursor: z.string().nullable(),
});
export type AiThreadPageView = z.infer<typeof aiThreadPageSchema>;

export const aiMessageSchema = z.object({
  id: z.uuid(),
  role: z.enum(AI_MESSAGE_ROLES),
  parts: z.array(aiStoredPartSchema),
  model: z.string().nullable(),
  inputTokens: z.int(),
  outputTokens: z.int(),
  cachedInputTokens: z.int(),
  createdAt: z.iso.datetime(),
});
export type AiMessageView = z.infer<typeof aiMessageSchema>;

export const aiThreadDetailSchema = aiThreadSchema.extend({
  messages: z.array(aiMessageSchema),
});
export type AiThreadDetailView = z.infer<typeof aiThreadDetailSchema>;

export const aiActionSchema = z.object({
  id: z.uuid(),
  action: z.string(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum([...AI_ACTION_STATUSES, 'expired']),
  result: z.record(z.string(), z.unknown()).nullable(),
  decidedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type AiActionView = z.infer<typeof aiActionSchema>;
