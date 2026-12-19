import { Logger } from '@nestjs/common';
import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import {
  baseUrl,
  choice,
  integer,
  optional,
  secret,
} from '../../core/config/env.helpers.js';
import { readEnv } from '../../core/config/env.js';

const AI_PROVIDERS = [
  'off',
  'anthropic',
  'openai',
  'google',
  'openai-compatible',
] as const;

/** Pinned default model ids per hosted provider, used when AI_MODEL / AI_MODEL_CHEAP are unset. */
export const DEFAULT_AI_MODELS = {
  anthropic: { default: 'claude-sonnet-5-5', cheap: 'claude-haiku-5-5' },
  openai: { default: 'gpt-5.4', cheap: 'gpt-5.4-mini' },
  google: { default: 'gemini-3.5-flash', cheap: 'gemini-3.5-flash-lite' },
} as const;

export const schema = z.object({
  /**
   * The AI provider: `off` (default: nothing is ever sent anywhere, 503
   * `ai_unavailable`), `anthropic`, `openai`, `google`, or `openai-compatible`
   * (Ollama, OpenRouter, LiteLLM, vLLM).
   */
  AI_PROVIDER: choice([...AI_PROVIDERS], 'off'),
  /** The API key for AI_PROVIDER (required for anthropic, openai and google; optional for local openai-compatible endpoints). */
  AI_API_KEY: secret(optional()),
  /**
   * Optional endpoint override for proxies or self-hosted servers (required
   * for `openai-compatible`, e.g. `http://localhost:11434/v1` or
   * `https://openrouter.ai/api/v1`). Bare hosts have the provider's version
   * path (`/v1`, `/v1beta`) appended automatically.
   */
  AI_BASE_URL: baseUrl(),
  /** The model of the `default` tier: a pinned id, never `latest`. Required for `openai-compatible`; unset uses the provider's pinned default. */
  AI_MODEL: optional(),
  /** The model of the `cheap` tier (short, simple tasks): a pinned id. Unset uses the provider's pinned default (or AI_MODEL for `openai-compatible`). */
  AI_MODEL_CHEAP: optional(),
  /** Milliseconds one attempt of a model call may take (at most two minutes: the worker's lock is three). */
  AI_TIMEOUT_MS: integer(60_000, { min: 1000, max: 120_000 }),
  /** The most tokens a model may answer with (includes reasoning tokens on thinking models). */
  AI_MAX_OUTPUT_TOKENS: integer(4096, { min: 64, max: 16384 }),
  /** Tries of a run the queue makes in all (a transient provider failure is retried). */
  AI_ATTEMPTS: integer(2, { min: 1, max: 5 }),
  /** Seconds an identical prompt is answered from Redis; 0: never. */
  AI_CACHE_TTL_SECONDS: integer(3600, { min: 0 }),
  /**
   * Ended runs older than this many days are deleted every night. A run is
   * the usage record (who asked, the model, the tokens): kept as long as
   * the audit log (AUDIT_RETENTION_DAYS), for a year's comparison of usage.
   */
  AI_RUN_RETENTION_DAYS: integer(400, { min: 1 }),
  /**
   * Assistant chat threads inactive for longer than this many days are deleted
   * every night along with their messages.
   */
  AI_THREAD_RETENTION_DAYS: integer(90, { min: 1 }),
});

/** Validates provider-dependent settings at startup and resolves per-provider default models. */
export function aiSettings(env: z.output<typeof schema>) {
  const provider = env.AI_PROVIDER;
  let model = env.AI_MODEL ?? '';
  let cheapModel = env.AI_MODEL_CHEAP ?? '';

  if (provider === 'openai-compatible') {
    if (!env.AI_BASE_URL || !env.AI_MODEL) {
      throw new Error(
        'Invalid environment:\nAI_PROVIDER=openai-compatible needs AI_BASE_URL and AI_MODEL',
      );
    }
    model = env.AI_MODEL;
    cheapModel = env.AI_MODEL_CHEAP ?? env.AI_MODEL;
  } else if (provider !== 'off') {
    if (!env.AI_API_KEY) {
      throw new Error(
        `Invalid environment:\nAI_PROVIDER=${provider} needs AI_API_KEY (or AI_API_KEY_FILE)`,
      );
    }
    const defaults = DEFAULT_AI_MODELS[provider];
    model = env.AI_MODEL ?? defaults.default;
    cheapModel = env.AI_MODEL_CHEAP ?? defaults.cheap;
  }

  return {
    provider,
    apiKey: env.AI_API_KEY,
    baseUrl: env.AI_BASE_URL,
    model,
    cheapModel,
    timeoutMs: env.AI_TIMEOUT_MS,
    maxOutputTokens: env.AI_MAX_OUTPUT_TOKENS,
    attempts: env.AI_ATTEMPTS,
    cacheTtlSeconds: env.AI_CACHE_TTL_SECONDS,
    runRetentionDays: env.AI_RUN_RETENTION_DAYS,
    threadRetentionDays: env.AI_THREAD_RETENTION_DAYS,
  };
}

/**
 * Before 0.10.0 the key was ANTHROPIC_API_KEY; nothing reads it now, so a
 * copy upgraded without renaming it has the helper off with no word. Said at
 * startup, not refused: the name is also many developers' shell variable.
 */
export function renamedKeyWarning(
  env: Record<string, string | undefined>,
): string | undefined {
  if (env.AI_PROVIDER !== undefined) return undefined;
  if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_API_KEY_FILE) return undefined;
  return 'ANTHROPIC_API_KEY is set, but since 0.10.0 the API reads AI_PROVIDER and AI_API_KEY: the AI helper is off. Set AI_PROVIDER=anthropic and AI_API_KEY (or AI_API_KEY_FILE) to turn it on, or AI_PROVIDER=off to keep it off and silence this.';
}

export const aiConfig = registerAs('ai', () => {
  const warning = renamedKeyWarning(process.env);
  if (warning) new Logger('AiConfig').warn(warning);
  return aiSettings(readEnv(schema));
});
export type AiConfig = ReturnType<typeof aiSettings>;
