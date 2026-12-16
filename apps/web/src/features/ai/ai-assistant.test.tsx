import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import type { Features } from '@/lib/session';
import { renderComponent } from '@/test/render-component';
import { problem, server } from '@/test/server';
import { AiAssistant } from './ai-assistant';

const encoder = new TextEncoder();

function sseResponse(events: (object | '[DONE]')[]): Response {
  const payload = events
    .map((event) =>
      event === '[DONE]'
        ? 'data: [DONE]\n\n'
        : `data: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
  return new HttpResponse(encoder.encode(payload), {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-vercel-ai-ui-message-stream': 'v1',
    },
  });
}

function mockAiSetting(enabled: boolean) {
  server.use(
    http.get('/v1/settings', () =>
      HttpResponse.json({
        items: [
          {
            key: 'ai.enabled',
            label: 'AI helper',
            description: null,
            flag: false,
            secret: false,
            scopes: ['tenant'],
            public: true,
            value: enabled,
            source: 'tenant',
            default: false,
            type: 'boolean',
            schema: {},
            canEdit: true,
            canSetMine: false,
            platform: null,
            canEditPlatform: false,
          },
        ],
      }),
    ),
  );
}

const THREAD_1 = {
  id: '01950000-0000-7000-8000-000000000001',
  title: 'Workspace roles check',
  lastMessageAt: '2026-12-16T08:00:00.000Z',
  createdAt: '2026-12-16T08:00:00.000Z',
  updatedAt: '2026-12-16T08:00:00.000Z',
};

function mockThreads(items: (typeof THREAD_1)[] = []) {
  const threads = [...items];
  server.use(
    http.get('/v1/ai/threads', () =>
      HttpResponse.json({ items: threads, nextCursor: null }),
    ),
    http.post('/v1/ai/threads', () => {
      const created = {
        ...THREAD_1,
        id: '01950000-0000-7000-8000-000000000099',
        title: '',
      };
      threads.unshift(created);
      return HttpResponse.json(created, { status: 201 });
    }),
    http.get('/v1/ai/threads/:id', ({ params }) => {
      const found = threads.find((t) => t.id === params.id);
      if (!found) return problem(404, 'not_found');
      return HttpResponse.json({
        ...found,
        messages: [
          {
            id: '01950000-0000-7000-8000-000000000010',
            role: 'user',
            parts: [{ type: 'text', text: 'Earlier saved question' }],
            model: null,
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            createdAt: '2026-12-16T08:00:00.000Z',
          },
          {
            id: '01950000-0000-7000-8000-000000000011',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Earlier saved answer' }],
            model: 'claude-sonnet-5-5',
            inputTokens: 20,
            outputTokens: 10,
            cachedInputTokens: 0,
            createdAt: '2026-12-16T08:00:01.000Z',
          },
        ],
      });
    }),
    http.delete('/v1/ai/threads/:id', ({ params }) => {
      const idx = threads.findIndex((t) => t.id === params.id);
      if (idx >= 0) threads.splice(idx, 1);
      return new HttpResponse(null, { status: 204 });
    }),
  );
}

const aiOn: Partial<Features> = { ai: true };

describe('AiAssistant', () => {
  it('stays hidden when the server has no AI provider or ai.enabled is off', async () => {
    mockAiSetting(true);
    mockThreads();
    const { unmount } = await renderComponent(<AiAssistant />, {
      features: { ai: false },
    });
    expect(
      screen.queryByRole('button', { name: 'Open AI assistant' }),
    ).not.toBeInTheDocument();
    unmount();

    mockAiSetting(false);
    await renderComponent(<AiAssistant />, { features: aiOn });
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: 'Open AI assistant' }),
      ).not.toBeInTheDocument();
    });
  });

  it('creates a thread, streams replies with collapsible Trace tool output, and starts a new chat', async () => {
    mockAiSetting(true);
    mockThreads();
    let capturedBody: Record<string, unknown> | undefined;
    server.use(
      http.post('/v1/ai/chat', async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        return sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          {
            type: 'tool-input-available',
            toolCallId: 'call-1',
            toolName: 'list_roles',
            input: {},
          },
          {
            type: 'tool-output-available',
            toolCallId: 'call-1',
            output: { items: [{ name: 'Administrator' }] },
          },
          { type: 'finish-step' },
          { type: 'start-step' },
          { type: 'text-start', id: 'text-0' },
          {
            type: 'text-delta',
            id: 'text-0',
            delta:
              '## Roles\n\n| Role | Access |\n| --- | --- |\n| **Administrator** | Full |\n',
          },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish-step' },
          { type: 'finish', finishReason: 'stop' },
          '[DONE]',
        ]);
      }),
    );

    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });

    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    expect(
      await screen.findByRole('heading', { name: 'AI assistant' }),
    ).toBeInTheDocument();

    const input = screen.getByRole('textbox', {
      name: 'Message the AI assistant',
    });
    await user.type(input, 'What roles exist?{Enter}');

    expect(await screen.findByText('What roles exist?')).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Roles' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Copy response' }),
    ).toBeInTheDocument();
    expect(capturedBody?.threadId).toBe('01950000-0000-7000-8000-000000000099');

    // Expand the collapsible Trace tool row to inspect tool output in CodeBlock.
    const toolTrigger = screen.getByRole('button', {
      name: /Checked list roles/i,
    });
    await user.click(toolTrigger);
    expect(await screen.findByText(/"Administrator"/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('What roles exist?')).not.toBeInTheDocument();
  });

  it('renders an interactive shadcn Questionnaire for ask_user and sends the selected choice', async () => {
    mockAiSetting(true);
    mockThreads();
    const sentTexts: string[] = [];
    let call = 0;
    server.use(
      http.post('/v1/ai/chat', async ({ request }) => {
        const body = (await request.json()) as {
          messages: { parts?: { type: string; text?: string }[] }[];
        };
        const text = body.messages
          .at(-1)
          ?.parts?.find((p) => p.type === 'text')?.text;
        if (text) sentTexts.push(text);
        call += 1;
        if (call === 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'start-step' },
            {
              type: 'tool-input-available',
              toolCallId: 'ask-1',
              toolName: 'ask_user',
              input: { questions: [] },
            },
            {
              type: 'tool-output-available',
              toolCallId: 'ask-1',
              output: {
                status: 'awaiting_user_response',
                questions: [
                  {
                    id: 'next',
                    prompt: 'What would you like to inspect?',
                    multiple: false,
                    allowCustom: true,
                    options: [
                      {
                        id: 'audit',
                        label: 'Recent audit logs',
                        description: 'Latest workspace events',
                      },
                      {
                        id: 'roles',
                        label: 'Roles & permissions',
                      },
                    ],
                  },
                ],
              },
            },
            { type: 'finish-step' },
            { type: 'finish', finishReason: 'stop' },
            '[DONE]',
          ]);
        }
        return sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          { type: 'text-start', id: 't1' },
          {
            type: 'text-delta',
            id: 't1',
            delta: 'Checking recent audit logs.',
          },
          { type: 'text-end', id: 't1' },
          { type: 'finish-step' },
          { type: 'finish', finishReason: 'stop' },
          '[DONE]',
        ]);
      }),
    );

    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    const input = screen.getByRole('textbox', {
      name: 'Message the AI assistant',
    });
    await user.type(input, 'Help me choose{Enter}');

    expect(
      await screen.findByText('What would you like to inspect?'),
    ).toBeInTheDocument();
    await user.click(screen.getByText('Recent audit logs'));
    await user.click(screen.getByRole('button', { name: 'Send answer' }));

    expect(
      await screen.findByText('Checking recent audit logs.'),
    ).toBeInTheDocument();
    expect(sentTexts).toEqual(['Help me choose', 'Recent audit logs']);
  });

  it('loads and deletes persisted threads from the history switcher', async () => {
    mockAiSetting(true);
    mockThreads([THREAD_1]);

    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });

    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    await user.click(await screen.findByRole('button', { name: 'History' }));
    await user.click(
      await screen.findByRole('button', { name: 'Workspace roles check' }),
    );

    expect(
      await screen.findByText('Earlier saved question'),
    ).toBeInTheDocument();
    expect(await screen.findByText('Earlier saved answer')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(
      await screen.findByRole('button', {
        name: 'Delete conversation: Workspace roles check',
      }),
    );

    await waitFor(() => {
      expect(
        screen.queryByText('Earlier saved question'),
      ).not.toBeInTheDocument();
    });
  });

  it('shows clear notices for ai_disabled, ai_unavailable, and ai_quota_exceeded', async () => {
    const cases = [
      {
        status: 403,
        code: 'ai_disabled',
        expected: /off for this workspace/i,
      },
      {
        status: 503,
        code: 'ai_unavailable',
        expected: /not available on this server/i,
      },
      {
        status: 429,
        code: 'ai_quota_exceeded',
        expected: /daily limit/i,
      },
    ] as const;

    for (const item of cases) {
      mockAiSetting(true);
      mockThreads();
      server.use(
        http.post('/v1/ai/chat', () =>
          problem(item.status, item.code, { detail: 'Refused' }),
        ),
      );
      const user = userEvent.setup();
      const { unmount } = await renderComponent(<AiAssistant />, {
        features: aiOn,
      });
      await user.click(
        await screen.findByRole('button', { name: 'Open AI assistant' }),
      );
      await user.click(
        await screen.findByRole('button', {
          name: 'What permissions does my account have?',
        }),
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(item.expected);
      unmount();
    }
  });

  it('cancels an in-flight stream when Stop is clicked', async () => {
    mockAiSetting(true);
    mockThreads();
    let aborted = false;
    server.use(
      http.post('/v1/ai/chat', ({ request }) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"type":"start"}\n\n' +
                  'data: {"type":"start-step"}\n\n' +
                  'data: {"type":"text-start","id":"text-0"}\n\n' +
                  'data: {"type":"text-delta","id":"text-0","delta":"Partial answer…"}\n\n',
              ),
            );
            request.signal.addEventListener('abort', () => {
              aborted = true;
              try {
                controller.close();
              } catch {
                // already closed
              }
            });
          },
        });
        return new HttpResponse(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'x-vercel-ai-ui-message-stream': 'v1',
          },
        });
      }),
    );

    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    await user.click(
      await screen.findByRole('button', {
        name: 'What permissions does my account have?',
      }),
    );
    expect(await screen.findByText('Partial answer…')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(aborted).toBe(true);
    });
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });
});
