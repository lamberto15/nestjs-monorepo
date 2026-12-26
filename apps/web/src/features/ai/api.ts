import { unwrap, type GetResponse } from '@nestjs-monorepo/api-client';
import { queryOptions } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { settingsQuery } from '@/features/settings/settings';

/** The tasks the AI helper offers (`task` of `POST /v1/ai/runs`, apps/api/src/modules/ai/README.md). */
export const AI_TASKS = ['summarize', 'classify'] as const;
export type AiTask = (typeof AI_TASKS)[number];

export type AiRun = GetResponse<'/v1/ai/runs/{id}'>;
export type AiThreadDetail = GetResponse<'/v1/ai/threads/{id}'>;
export type AiUsage = GetResponse<'/v1/ai/usage'>;
export type AiAction = GetResponse<'/v1/ai/actions/{id}'>;
export type AiModelTier = 'default' | 'cheap';

/** The setting that opts a tenant in; public, so every signed-in user reads it. */
export const AI_ENABLED_KEY = 'ai.enabled';

export const aiKeys = {
  run: (id: string) => ['ai', 'run', id] as const,
  usage: () => ['ai', 'usage'] as const,
  threads: () => ['ai', 'threads'] as const,
  thread: (id: string) => ['ai', 'thread', id] as const,
  action: (id: string) => ['ai', 'action', id] as const,
};

/** `GET /v1/ai/usage`: active provider, model tiers, and daily tenant quota. */
export const aiUsageQuery = queryOptions({
  queryKey: aiKeys.usage(),
  queryFn: () => unwrap(api.GET('/v1/ai/usage')),
});

/** `GET /v1/ai/threads`: the caller's recent assistant conversations. */
export const aiThreadsQuery = queryOptions({
  queryKey: aiKeys.threads(),
  queryFn: () =>
    unwrap(api.GET('/v1/ai/threads', { params: { query: { limit: 30 } } })),
});

/** `GET /v1/ai/threads/{id}`: one conversation with its persisted messages. */
export const aiThreadQuery = (id: string) =>
  queryOptions({
    queryKey: aiKeys.thread(id),
    queryFn: () =>
      unwrap(api.GET('/v1/ai/threads/{id}', { params: { path: { id } } })),
  });

/** `POST /v1/ai/threads`: creates a private assistant conversation thread. */
export const createAiThread = (body: { title?: string } = {}) =>
  unwrap(api.POST('/v1/ai/threads', { body }));

/** `POST /v1/ai/threads/{id}/rewind`: deletes all messages after `messageId`. */
export const rewindAiThread = (id: string, messageId: string) =>
  unwrap(
    api.POST('/v1/ai/threads/{id}/rewind', {
      params: { path: { id } },
      body: { messageId },
    }),
  );

/** `DELETE /v1/ai/threads/{id}`: deletes a thread and all of its messages. */
export const deleteAiThread = (id: string) =>
  unwrap(api.DELETE('/v1/ai/threads/{id}', { params: { path: { id } } }));

/** `GET /v1/ai/actions/{id}`: status of a proposed AI write action. */
export const aiActionQuery = (id: string) =>
  queryOptions({
    queryKey: aiKeys.action(id),
    queryFn: () =>
      unwrap(api.GET('/v1/ai/actions/{id}', { params: { path: { id } } })),
  });

/** `POST /v1/ai/actions/{id}/approve`: approves and executes a proposed write. */
export const approveAiAction = (id: string) =>
  unwrap(api.POST('/v1/ai/actions/{id}/approve', { params: { path: { id } } }));

/** `POST /v1/ai/actions/{id}/deny`: denies a proposed write without executing. */
export const denyAiAction = (id: string) =>
  unwrap(api.POST('/v1/ai/actions/{id}/deny', { params: { path: { id } } }));

/**
 * `POST /v1/ai/runs`: 202 with the run's id, a queue worker does the rest.
 * 403 `ai_disabled`, 409 `ai_pending`, 429 `ai_quota_exceeded` and 503
 * `ai_unavailable` are the callers' to handle.
 */
export const requestAiRun = (body: {
  source: string;
  recordId: string;
  task: AiTask;
}) => unwrap(api.POST('/v1/ai/runs', { body }));

/** `GET /v1/ai/runs/{id}`: the run's state, then its answer (kept an hour). */
export const aiRunQuery = (id: string) =>
  queryOptions({
    queryKey: aiKeys.run(id),
    queryFn: () =>
      unwrap(api.GET('/v1/ai/runs/{id}', { params: { path: { id } } })),
  });

/** Whether a run is over: nothing more will change. */
export const isOver = (run: Pick<AiRun, 'status'> | undefined) =>
  run?.status === 'completed' || run?.status === 'failed';

export interface SummarizeOutput {
  summary: string;
  keyPoints: string[];
}
export interface ClassifyOutput {
  sentiment: 'positive' | 'neutral' | 'negative';
  topic: string;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** The answer of a summarize run, or undefined when it is not that shape. */
export function asSummary(
  output: AiRun['output'],
): SummarizeOutput | undefined {
  return output &&
    typeof output.summary === 'string' &&
    isStrings(output.keyPoints)
    ? { summary: output.summary, keyPoints: output.keyPoints }
    : undefined;
}

/** The answer of a classify run, or undefined when it is not that shape. */
export function asClassification(
  output: AiRun['output'],
): ClassifyOutput | undefined {
  return output &&
    (output.sentiment === 'positive' ||
      output.sentiment === 'neutral' ||
      output.sentiment === 'negative') &&
    typeof output.topic === 'string'
    ? { sentiment: output.sentiment, topic: output.topic }
    : undefined;
}

/**
 * Whether the tenant has turned the helper off: `ai.enabled` is a public
 * setting, so `GET /v1/settings` lists it to every signed-in user. (Whether
 * the server has a provider at all is `GET /v1/features`' `ai`.) A 403
 * `ai_disabled` on a click is still handled, for a change since this was read.
 */
export const aiOffQuery = queryOptions({
  ...settingsQuery,
  staleTime: 5 * 60_000,
  retry: false,
  meta: { errorToast: false },
  select: (items) =>
    items.find((s) => s.key === AI_ENABLED_KEY)?.value === false,
});
