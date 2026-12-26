import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { AiModuleOptions } from '@nestjs/ai';
import { declareSecrets } from '../../core/logging/redaction.js';
import { DEFAULT_AI_MODELS, type AiConfig } from './ai.config.js';

// A prompt holds a record's personal data: never in a log line or an error report.
declareSecrets({
  fields: ['prompt', 'systemPrompt', 'completion', 'messages'],
});

/** The helper is on while AI_PROVIDER is not `off`; off, nothing is ever sent anywhere (503 `ai_unavailable`). */
export const aiEnabled = (config: AiConfig) => config.provider !== 'off';

/** Appends a provider's default API version path when AI_BASE_URL is a bare host. */
function withDefaultPath(
  url: string | undefined,
  suffix: string,
): string | undefined {
  if (!url) return undefined;
  return new URL(url).pathname === '/' ? `${url}${suffix}` : url;
}

/**
 * The models of `AiModule` (@nestjs/ai): `default` and `cheap` on the
 * configured provider (`AI_PROVIDER`), pinned by AI_MODEL and AI_MODEL_CHEAP
 * (or the provider's pinned defaults). The package's own retries are off and
 * every attempt is limited by AI_TIMEOUT_MS: background runs retry as a whole
 * job (AI_ATTEMPTS), so the work is never paid for twice by two layers.
 *
 * When `AI_PROVIDER=anthropic`, ephemeral prompt caching is enabled in
 * `defaults.providerOptions` (OpenAI and Gemini handle prefix caching
 * automatically). When `AI_PROVIDER=off`, placeholder models satisfy
 * `@nestjs/ai`'s non-empty registry check and are never called while
 * `aiEnabled()` is false.
 */
export function aiModuleOptions(config: AiConfig): AiModuleOptions {
  const defaults: NonNullable<AiModuleOptions['defaults']> = {
    retry: false,
    timeout: config.timeoutMs,
  };

  switch (config.provider) {
    case 'off': {
      const placeholder = createAnthropic({ apiKey: undefined });
      return {
        models: {
          default: placeholder(DEFAULT_AI_MODELS.anthropic.default),
          cheap: placeholder(DEFAULT_AI_MODELS.anthropic.cheap),
        },
        defaults,
      };
    }
    case 'anthropic': {
      const anthropic = createAnthropic({
        apiKey: config.apiKey,
        baseURL: withDefaultPath(config.baseUrl, '/v1'),
      });
      return {
        models: {
          default: anthropic(config.model),
          cheap: anthropic(config.cheapModel),
        },
        defaults: {
          ...defaults,
          providerOptions: {
            anthropic: { cacheControl: { type: 'ephemeral' } },
          },
        },
      };
    }
    case 'openai': {
      const openai = createOpenAI({
        apiKey: config.apiKey,
        baseURL: withDefaultPath(config.baseUrl, '/v1'),
      });
      return {
        models: {
          default: openai(config.model),
          cheap: openai(config.cheapModel),
        },
        defaults,
      };
    }
    case 'google': {
      const google = createGoogleGenerativeAI({
        apiKey: config.apiKey,
        baseURL: withDefaultPath(config.baseUrl, '/v1beta'),
      });
      return {
        models: {
          default: google(config.model),
          cheap: google(config.cheapModel),
        },
        defaults,
      };
    }
    case 'openai-compatible': {
      const compatible = createOpenAICompatible({
        name: 'openai-compatible',
        baseURL: config.baseUrl!,
        ...(config.apiKey && { apiKey: config.apiKey }),
        includeUsage: true,
        supportsStructuredOutputs: true,
      });
      return {
        models: {
          default: compatible.chatModel(config.model),
          cheap: compatible.chatModel(config.cheapModel),
        },
        defaults,
      };
    }
  }
}
