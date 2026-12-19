import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AiModelError, AiModule, AiService } from '@nestjs/ai';
import { Test } from '@nestjs/testing';
import { APICallError } from 'ai';
import { z } from 'zod';
import {
  aiSettings,
  DEFAULT_AI_MODELS,
  renamedKeyWarning,
  schema,
  type AiConfig,
} from './ai.config.js';
import { aiEnabled, aiModuleOptions } from './ai.models.js';

/** Provider HTTP stubs on loopback: no real network call is ever made. */
describe('aiConfig and aiModuleOptions', () => {
  let server: Server;
  let status = 200;
  let body: unknown;
  const seen: {
    url?: string;
    headers: Record<string, unknown>;
    body: unknown;
  }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = raw;
        try {
          parsed = raw ? JSON.parse(raw) : undefined;
        } catch {
          // keep raw string
        }
        seen.push({ url: req.url, headers: req.headers, body: parsed });
        res
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
  });
  afterAll(() => {
    server.close();
  });

  const host = () =>
    `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const config = (values: Partial<AiConfig> = {}): AiConfig => ({
    provider: 'anthropic',
    apiKey: 'sk-ant-test',
    baseUrl: host(),
    model: DEFAULT_AI_MODELS.anthropic.default,
    cheapModel: DEFAULT_AI_MODELS.anthropic.cheap,
    timeoutMs: 2000,
    maxOutputTokens: 1024,
    attempts: 2,
    cacheTtlSeconds: 0,
    runRetentionDays: 400,
    threadRetentionDays: 30,
    ...values,
  });

  const ask = async (
    overrides: Partial<AiConfig> = {},
    options: { instructions?: string } = {},
  ) => {
    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot(aiModuleOptions(config(overrides)))],
    }).compile();
    return moduleRef.get(AiService).generateObject({
      model: 'cheap',
      prompt: 'p',
      ...options,
      schema: z.object({ ok: z.boolean() }),
    });
  };

  describe('aiSettings', () => {
    const parse = (env: Record<string, string>) =>
      aiSettings(schema.parse(env));

    it('warns when only the pre-0.10.0 ANTHROPIC_API_KEY is set', () => {
      expect(renamedKeyWarning({ ANTHROPIC_API_KEY: 'k' })).toMatch(
        /AI_PROVIDER=anthropic and AI_API_KEY/,
      );
      expect(renamedKeyWarning({ ANTHROPIC_API_KEY_FILE: '/run/k' })).toMatch(
        /ANTHROPIC_API_KEY is set/,
      );
      // AI_PROVIDER chosen, even off: renamed already, or the shell's own key.
      expect(
        renamedKeyWarning({ ANTHROPIC_API_KEY: 'k', AI_PROVIDER: 'off' }),
      ).toBeUndefined();
      expect(renamedKeyWarning({})).toBeUndefined();
    });

    it('defaults to off with nothing sent', () => {
      const off = parse({});
      expect(off.provider).toBe('off');
      expect(aiEnabled(off)).toBe(false);
    });

    it('resolves pinned per-provider defaults and requires AI_API_KEY for hosted providers', () => {
      for (const provider of ['anthropic', 'openai', 'google'] as const) {
        expect(() => parse({ AI_PROVIDER: provider })).toThrow(
          /needs AI_API_KEY/,
        );
        const resolved = parse({ AI_PROVIDER: provider, AI_API_KEY: 'k' });
        expect(aiEnabled(resolved)).toBe(true);
        expect(resolved.model).toBe(DEFAULT_AI_MODELS[provider].default);
        expect(resolved.cheapModel).toBe(DEFAULT_AI_MODELS[provider].cheap);
      }
      const custom = parse({
        AI_PROVIDER: 'openai',
        AI_API_KEY: 'k',
        AI_MODEL: 'gpt-5.4-pro',
        AI_MODEL_CHEAP: 'gpt-5-nano',
      });
      expect(custom.model).toBe('gpt-5.4-pro');
      expect(custom.cheapModel).toBe('gpt-5-nano');
    });

    it('requires AI_BASE_URL and AI_MODEL for openai-compatible, allowing an optional key', () => {
      expect(() =>
        parse({ AI_PROVIDER: 'openai-compatible', AI_BASE_URL: host() }),
      ).toThrow(/needs AI_BASE_URL and AI_MODEL/);
      expect(() =>
        parse({ AI_PROVIDER: 'openai-compatible', AI_MODEL: 'llama3.3' }),
      ).toThrow(/needs AI_BASE_URL and AI_MODEL/);
      const local = parse({
        AI_PROVIDER: 'openai-compatible',
        AI_BASE_URL: `${host()}/v1`,
        AI_MODEL: 'llama3.3',
      });
      expect(aiEnabled(local)).toBe(true);
      expect(local.apiKey).toBeUndefined();
      expect(local.model).toBe('llama3.3');
      expect(local.cheapModel).toBe('llama3.3');
    });
  });

  it('anthropic: calls /v1/messages with prompt caching enabled and reports cachedInputTokens', async () => {
    const options = aiModuleOptions(config());
    expect(options.defaults?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    });

    status = 200;
    body = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: DEFAULT_AI_MODELS.anthropic.cheap,
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"ok":true}' }],
      usage: {
        input_tokens: 12,
        cache_read_input_tokens: 8,
        output_tokens: 3,
      },
    };
    const result = await ask({}, { instructions: 'System guide.' });
    expect(result.object).toEqual({ ok: true });
    expect(result.usage).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 8,
      outputTokens: 3,
    });
    expect(result.model.modelId).toBe(DEFAULT_AI_MODELS.anthropic.cheap);
    const req = seen.at(-1)!;
    expect(req.url).toBe('/v1/messages');
    expect(req.headers['x-api-key']).toBe('sk-ant-test');
    expect(req.body).toMatchObject({
      cache_control: { type: 'ephemeral' },
    });
  });

  it('openai: routes to OpenAI API with bearer key and no Anthropic providerOptions', async () => {
    const cfg = config({
      provider: 'openai',
      apiKey: 'sk-openai-test',
      model: DEFAULT_AI_MODELS.openai.default,
      cheapModel: DEFAULT_AI_MODELS.openai.cheap,
    });
    expect(aiModuleOptions(cfg).defaults?.providerOptions).toBeUndefined();

    status = 200;
    body = {
      id: 'resp_1',
      created_at: 1_700_000_000,
      model: DEFAULT_AI_MODELS.openai.cheap,
      output: [
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'output_text', text: '{"ok":true}', annotations: [] },
          ],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 4 },
    };
    const result = await ask(cfg);
    expect(result.object).toEqual({ ok: true });
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 4 });
    const req = seen.at(-1)!;
    expect(req.url).toMatch(/^\/v1\//);
    expect(req.headers.authorization).toBe('Bearer sk-openai-test');
  });

  it('google: routes to Gemini API with x-goog-api-key', async () => {
    status = 200;
    body = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: '{"ok":true}' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: {
        promptTokenCount: 15,
        cachedContentTokenCount: 5,
        candidatesTokenCount: 6,
      },
    };
    const result = await ask({
      provider: 'google',
      apiKey: 'goog-test',
      model: DEFAULT_AI_MODELS.google.default,
      cheapModel: DEFAULT_AI_MODELS.google.cheap,
    });
    expect(result.object).toEqual({ ok: true });
    expect(result.usage).toMatchObject({
      inputTokens: 15,
      cachedInputTokens: 5,
      outputTokens: 6,
    });
    const req = seen.at(-1)!;
    expect(req.url).toContain('/v1beta/models/');
    expect(req.headers['x-goog-api-key']).toBe('goog-test');
  });

  it('openai-compatible: calls chat/completions and works without an API key', async () => {
    status = 200;
    body = {
      id: 'chatcmpl-1',
      model: 'local-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '{"ok":true}' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    };
    const result = await ask({
      provider: 'openai-compatible',
      apiKey: undefined,
      baseUrl: `${host()}/v1`,
      model: 'local-model',
      cheapModel: 'local-model',
    });
    expect(result.object).toEqual({ ok: true });
    expect(result.usage).toMatchObject({ inputTokens: 9, outputTokens: 2 });
    const req = seen.at(-1)!;
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.headers.authorization).toBeUndefined();
  });

  it('makes one attempt only (the queue retries), and tells a retryable failure from a refusal', async () => {
    const before = seen.length;
    status = 529;
    body = { type: 'error', error: { type: 'overloaded_error', message: 'x' } };
    const overloaded = await ask().catch((error: unknown) => error);
    expect(overloaded).toBeInstanceOf(AiModelError);
    expect((overloaded as AiModelError).cause).toMatchObject({
      isRetryable: true,
    });
    expect(seen.length - before).toBe(1);

    status = 400;
    body = {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'x' },
    };
    const refused = (await ask().catch((error: unknown) => error)) as Error;
    expect(APICallError.isInstance(refused.cause)).toBe(true);
    expect(refused.cause).toMatchObject({ isRetryable: false });
  });
});
