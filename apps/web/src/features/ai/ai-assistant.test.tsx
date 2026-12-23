import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '@/lib/errors';
import { createSession, type Features } from '@/lib/session';
import { renderComponent } from '@/test/render-component';
import { problem, server } from '@/test/server';
import { AiAssistant } from './ai-assistant';
// The app loads it on the first click; on a loaded machine that takes longer
// than findBy* waits.
import './ai-assistant-drawer';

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
    http.get('/v1/ai/usage', () =>
      HttpResponse.json({
        provider: 'anthropic',
        models: { default: 'claude-sonnet-5-5', cheap: 'claude-haiku-5-5' },
        maxFileBytes: 2 * 1024 * 1024,
        quota: {
          key: 'ai.tokensPerDay',
          used: 50_000,
          limit: 500_000,
          resetsAt: '2026-12-17T00:00:00.000Z',
        },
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

const MSG_1 = {
  id: '01950000-0000-7000-8000-000000000010',
  role: 'user' as const,
  parts: [{ type: 'text', text: 'Earlier saved question' }],
  model: null,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  createdAt: '2026-12-16T08:00:00.000Z',
};

const MSG_2 = {
  id: '01950000-0000-7000-8000-000000000011',
  role: 'assistant' as const,
  parts: [{ type: 'text', text: 'Earlier saved answer' }],
  model: 'claude-sonnet-5-5',
  inputTokens: 20,
  outputTokens: 10,
  cachedInputTokens: 5,
  createdAt: '2026-12-16T08:00:01.000Z',
};

const MSG_3 = {
  id: '01950000-0000-7000-8000-000000000012',
  role: 'user' as const,
  parts: [{ type: 'text', text: 'Follow-up question' }],
  model: null,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  createdAt: '2026-12-16T08:00:02.000Z',
};

const MSG_4 = {
  id: '01950000-0000-7000-8000-000000000013',
  role: 'assistant' as const,
  parts: [{ type: 'text', text: 'Follow-up answer' }],
  model: 'claude-sonnet-5-5',
  inputTokens: 30,
  outputTokens: 15,
  cachedInputTokens: 10,
  createdAt: '2026-12-16T08:00:03.000Z',
};

function mockThreads(
  items: (typeof THREAD_1)[] = [],
  savedMessages = [MSG_1, MSG_2],
) {
  const threads = [...items];
  let messages = [...savedMessages];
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
        messages: params.id === THREAD_1.id ? messages : [],
      });
    }),
    http.post('/v1/ai/threads/:id/rewind', async ({ params, request }) => {
      const body = (await request.json()) as { messageId: string };
      const idx = messages.findIndex((m) => m.id === body.messageId);
      if (idx >= 0) messages = messages.slice(0, idx + 1);
      const found = threads.find((t) => t.id === params.id) ?? THREAD_1;
      return HttpResponse.json({ ...found, messages });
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

  it('creates a thread, shows usage badge, switches model tier, streams replies with Trace and sources, and starts a new chat', async () => {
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
          {
            type: 'source-url',
            sourceId: 'src-1',
            url: 'https://docs.example.com/roles',
            title: 'Roles guide',
          },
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
    await waitFor(() => {
      expect(input).toHaveFocus();
    });

    // Daily quota usage indicator shows 10% (50k / 500k).
    expect(
      await screen.findByRole('button', { name: 'AI usage & quota' }),
    ).toHaveTextContent('10%');

    // Expand & collapse toggle widens the sheet drawer from sm:max-w-xl to sm:max-w-4xl.
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('data-[side=right]:sm:max-w-xl');
    await user.click(screen.getByRole('button', { name: 'Expand drawer' }));
    expect(dialog.className).toContain('data-[side=right]:sm:max-w-4xl');
    await user.click(screen.getByRole('button', { name: 'Collapse drawer' }));
    expect(dialog.className).toContain('data-[side=right]:sm:max-w-xl');

    // Switch model tier to Fast (cheap).
    await user.click(screen.getByRole('button', { name: 'Model tier' }));
    await user.click(
      await screen.findByRole('menuitemradio', { name: /Fast/i }),
    );

    await user.type(input, 'What roles exist?{Enter}');

    expect(await screen.findByText('What roles exist?')).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Roles' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Copy response' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Used 1 source')).toBeInTheDocument();
    expect(capturedBody?.threadId).toBe('01950000-0000-7000-8000-000000000099');
    expect(capturedBody?.model).toBe('cheap');

    // Expand the collapsible Trace tool row to inspect tool output in CodeBlock.
    const toolTrigger = screen.getByRole('button', {
      name: /Checked list roles/i,
    });
    await user.click(toolTrigger);
    expect(await screen.findByText(/"Administrator"/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('What roles exist?')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(input).toHaveFocus();
    });
  });

  it('renders no image and no unsafe link from the model output', async () => {
    mockAiSetting(true);
    mockThreads();
    server.use(
      http.post('/v1/ai/chat', () =>
        sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          { type: 'text-start', id: 'text-0' },
          {
            type: 'text-delta',
            id: 'text-0',
            delta:
              'Done ![x](https://evil.example/p?d=1) [bad](javascript:alert(1)) [good](https://ok.example/a)',
          },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish-step' },
          { type: 'finish', finishReason: 'stop' },
          '[DONE]',
        ]),
      ),
    );
    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    await user.type(
      await screen.findByRole('textbox', { name: 'Message the AI assistant' }),
      'hi{Enter}',
    );
    const good = await screen.findByRole('link', { name: 'good' });
    expect(good).toHaveAttribute('href', 'https://ok.example/a');
    expect(document.querySelector('img')).toBeNull();
    expect(screen.queryByRole('link', { name: 'bad' })).toBeNull();
    expect(document.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it('clears the thread when the session changes, an impersonation in the same tenant included', async () => {
    mockAiSetting(true);
    mockThreads();
    server.use(
      http.post('/v1/ai/chat', () =>
        sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          { type: 'text-start', id: 'text-0' },
          { type: 'text-delta', id: 'text-0', delta: 'An answer' },
          { type: 'text-end', id: 'text-0' },
          { type: 'finish-step' },
          { type: 'finish', finishReason: 'stop' },
          '[DONE]',
        ]),
      ),
    );
    const queryClient = createQueryClient(() => undefined);
    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn, queryClient });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    await user.type(
      await screen.findByRole('textbox', { name: 'Message the AI assistant' }),
      'My question{Enter}',
    );
    expect(await screen.findByText('An answer')).toBeInTheDocument();

    await act(() => createSession(queryClient).reset());
    await waitFor(() =>
      expect(screen.queryByText('My question')).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('An answer')).not.toBeInTheDocument();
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

  it('renders a confirmation Item card for proposed writes and approves it via /v1/ai/actions/:id/approve', async () => {
    mockAiSetting(true);
    mockThreads();
    const actionId = '01950000-0000-7000-8000-000000000777';
    let approved = false;
    const sentTexts: string[] = [];
    let chatCall = 0;
    server.use(
      http.get('/v1/ai/actions/:id', () =>
        HttpResponse.json({
          id: actionId,
          action: 'settings.update',
          summary: 'Update setting auth.mfaRequired (tenant) to true',
          payload: { key: 'auth.mfaRequired', value: true, scope: 'tenant' },
          status: approved ? 'executed' : 'pending',
          result: approved ? { updated: true } : null,
          decidedAt: approved ? '2026-12-16T08:05:00.000Z' : null,
          expiresAt: '2026-12-16T08:20:00.000Z',
          createdAt: '2026-12-16T08:05:00.000Z',
        }),
      ),
      http.post('/v1/ai/actions/:id/approve', () => {
        approved = true;
        return HttpResponse.json({
          id: actionId,
          action: 'settings.update',
          summary: 'Update setting auth.mfaRequired (tenant) to true',
          payload: { key: 'auth.mfaRequired', value: true, scope: 'tenant' },
          status: 'executed',
          result: { updated: true },
          decidedAt: '2026-12-16T08:05:00.000Z',
          expiresAt: '2026-12-16T08:20:00.000Z',
          createdAt: '2026-12-16T08:05:00.000Z',
        });
      }),
      http.post('/v1/ai/chat', async ({ request }) => {
        const body = (await request.json()) as {
          messages: { parts?: { type: string; text?: string }[] }[];
        };
        const text = body.messages
          .at(-1)
          ?.parts?.find((p) => p.type === 'text')?.text;
        if (text) sentTexts.push(text);
        chatCall += 1;
        if (chatCall === 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'start-step' },
            {
              type: 'tool-input-available',
              toolCallId: 'act-1',
              toolName: 'propose_update_setting',
              input: { key: 'auth.mfaRequired', value: true },
            },
            {
              type: 'tool-output-available',
              toolCallId: 'act-1',
              output: {
                status: 'approval_required',
                actionId,
                action: 'settings.update',
                summary: 'Update setting auth.mfaRequired (tenant) to true',
                payload: {
                  key: 'auth.mfaRequired',
                  value: true,
                  scope: 'tenant',
                },
                expiresAt: '2026-12-16T08:20:00.000Z',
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
          { type: 'text-start', id: 'done-1' },
          { type: 'text-delta', id: 'done-1', delta: 'MFA is now required.' },
          { type: 'text-end', id: 'done-1' },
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
    await user.type(
      screen.getByRole('textbox', { name: 'Message the AI assistant' }),
      'Require MFA{Enter}',
    );

    expect(
      await screen.findByText(
        'Update setting auth.mfaRequired (tenant) to true',
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByText('Approved & applied')).toBeInTheDocument();
    expect(screen.getByText('Result')).toBeInTheDocument();
    expect(await screen.findByText('MFA is now required.')).toBeInTheDocument();
    expect(approved).toBe(true);
    expect(sentTexts).toEqual([
      'Require MFA',
      'Approved: Update setting auth.mfaRequired (tenant) to true',
    ]);
  });

  it('sends the follow-up of an approval made while the answer still streams, once it ends', async () => {
    mockAiSetting(true);
    mockThreads();
    const actionId = '01950000-0000-7000-8000-000000000778';
    const summary = 'Update setting auth.mfaRequired (tenant) to true';
    const action = {
      id: actionId,
      action: 'api.call',
      summary,
      payload: { method: 'PUT', path: '/v1/settings/auth.mfaRequired' },
      expiresAt: '2026-12-16T08:20:00.000Z',
      createdAt: '2026-12-16T08:05:00.000Z',
    };
    let approved = false;
    const sentTexts: string[] = [];
    let finishFirst = () => {};
    const sse = (event: object | '[DONE]') =>
      encoder.encode(
        `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`,
      );
    server.use(
      http.get('/v1/ai/actions/:id', () =>
        HttpResponse.json({
          ...action,
          status: approved ? 'executed' : 'pending',
          result: null,
          decidedAt: null,
        }),
      ),
      http.post('/v1/ai/actions/:id/approve', () => {
        approved = true;
        return HttpResponse.json({
          ...action,
          status: 'executed',
          result: { status: 200 },
          decidedAt: '2026-12-16T08:05:00.000Z',
        });
      }),
      http.post('/v1/ai/chat', async ({ request }) => {
        const body = (await request.json()) as {
          messages: { parts?: { type: string; text?: string }[] }[];
        };
        const text = body.messages
          .at(-1)
          ?.parts?.find((p) => p.type === 'text')?.text;
        if (text) sentTexts.push(text);
        if (sentTexts.length > 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'start-step' },
            { type: 'text-start', id: 'done-1' },
            { type: 'text-delta', id: 'done-1', delta: 'MFA is now on.' },
            { type: 'text-end', id: 'done-1' },
            { type: 'finish-step' },
            { type: 'finish', finishReason: 'stop' },
            '[DONE]',
          ]);
        }
        // The proposal, then an answer that goes on until the test ends it.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const event of [
              { type: 'start' },
              { type: 'start-step' },
              {
                type: 'tool-input-available',
                toolCallId: 'act-1',
                toolName: 'propose_api_call',
                input: {},
              },
              {
                type: 'tool-output-available',
                toolCallId: 'act-1',
                output: {
                  status: 'approval_required',
                  actionId,
                  action: action.action,
                  summary,
                  payload: action.payload,
                  expiresAt: action.expiresAt,
                },
              },
              { type: 'finish-step' },
              { type: 'start-step' },
              { type: 'text-start', id: 'text-1' },
              { type: 'text-delta', id: 'text-1', delta: 'Approve it to…' },
            ]) {
              controller.enqueue(sse(event));
            }
            finishFirst = () => {
              for (const event of [
                { type: 'text-end', id: 'text-1' },
                { type: 'finish-step' },
                { type: 'finish', finishReason: 'stop' },
                '[DONE]' as const,
              ]) {
                controller.enqueue(sse(event));
              }
              controller.close();
            };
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
    await user.type(
      screen.getByRole('textbox', { name: 'Message the AI assistant' }),
      'Require MFA{Enter}',
    );
    expect(await screen.findByText(action.payload.path)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved & applied')).toBeInTheDocument();
    // Still streaming: nothing is sent over it.
    expect(sentTexts).toEqual(['Require MFA']);

    act(() => finishFirst());
    expect(await screen.findByText('MFA is now on.')).toBeInTheDocument();
    expect(sentTexts).toEqual(['Require MFA', `Approved: ${summary}`]);
  });

  it('approves every pending card of an answer at once: each on its own, one follow-up for all', async () => {
    mockAiSetting(true);
    mockThreads();
    const failure = 'An idempotency key is required for this operation.';
    const cards = ['Ana', 'Ben', 'Cy'].map((name, i) => ({
      id: `01950000-0000-7000-8000-00000000080${i}`,
      action: 'api.call',
      summary: `Submit the survey for ${name}`,
      payload: { method: 'POST', path: '/v1/forms/f1/submissions' },
      expiresAt: '2026-12-16T08:20:00.000Z',
      createdAt: '2026-12-16T08:05:00.000Z',
    }));
    const status = new Map(cards.map((c) => [c.id, 'pending']));
    const approvedIds: string[] = [];
    const sentTexts: string[] = [];
    const view = (card: (typeof cards)[number]) => ({
      ...card,
      status: status.get(card.id),
      result:
        status.get(card.id) === 'failed'
          ? { error: failure }
          : status.get(card.id) === 'executed'
            ? { status: 201 }
            : null,
      decidedAt: null,
    });
    server.use(
      http.get('/v1/ai/actions/:id', ({ params }) =>
        HttpResponse.json(view(cards.find((c) => c.id === params.id)!)),
      ),
      http.post('/v1/ai/actions/:id/approve', ({ params }) => {
        const card = cards.find((c) => c.id === params.id)!;
        approvedIds.push(card.id);
        if (card === cards[1]) {
          status.set(card.id, 'failed');
          return HttpResponse.json(
            {
              type: 'about:blank',
              title: 'Bad Request',
              status: 400,
              detail: failure,
            },
            {
              status: 400,
              headers: { 'content-type': 'application/problem+json' },
            },
          );
        }
        status.set(card.id, 'executed');
        return HttpResponse.json(view(card));
      }),
      http.post('/v1/ai/chat', async ({ request }) => {
        const body = (await request.json()) as {
          messages: { parts?: { type: string; text?: string }[] }[];
        };
        const text = body.messages
          .at(-1)
          ?.parts?.find((p) => p.type === 'text')?.text;
        if (text) sentTexts.push(text);
        if (sentTexts.length > 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'start-step' },
            { type: 'text-start', id: 'done-1' },
            { type: 'text-delta', id: 'done-1', delta: 'Two are in.' },
            { type: 'text-end', id: 'done-1' },
            { type: 'finish-step' },
            { type: 'finish', finishReason: 'stop' },
            '[DONE]',
          ]);
        }
        return sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          ...cards.flatMap((card, i) => [
            {
              type: 'tool-input-available',
              toolCallId: `act-${i}`,
              toolName: 'propose_api_call',
              input: {},
            },
            {
              type: 'tool-output-available',
              toolCallId: `act-${i}`,
              output: {
                status: 'approval_required',
                actionId: card.id,
                action: card.action,
                summary: card.summary,
                payload: card.payload,
                expiresAt: card.expiresAt,
              },
            },
          ]),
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
    await user.type(
      screen.getByRole('textbox', { name: 'Message the AI assistant' }),
      'Submit the surveys{Enter}',
    );
    await user.click(
      await screen.findByRole('button', { name: 'Approve all (3)' }),
    );

    expect(await screen.findByText('Two are in.')).toBeInTheDocument();
    expect(approvedIds).toEqual(cards.map((c) => c.id));
    expect(screen.getAllByText('Approved & applied')).toHaveLength(2);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(failure)).toBeInTheDocument();
    expect(sentTexts).toEqual([
      'Submit the surveys',
      `Approved: ${cards[0]!.summary}\nApproved: ${cards[2]!.summary}`,
    ]);
    expect(
      screen.queryByRole('button', { name: /Approve all/ }),
    ).not.toBeInTheDocument();
  });

  it('shows the stored call of an api.call card, every value unfolded, before the title the model gave it', async () => {
    mockAiSetting(true);
    mockThreads();
    const actionId = '01950000-0000-7000-8000-000000000888';
    const payload = {
      method: 'DELETE',
      path: '/v1/webhooks/wh_1',
      body: { reason: 'unused' },
    };
    let approved = false;
    let chatCall = 0;
    server.use(
      http.get('/v1/ai/actions/:id', () =>
        HttpResponse.json({
          id: actionId,
          action: 'api.call',
          summary: 'Delete webhook endpoint',
          payload,
          status: approved ? 'executed' : 'pending',
          result: approved
            ? { status: 204, method: 'DELETE', path: '/v1/webhooks/wh_1' }
            : null,
          decidedAt: approved ? '2026-12-16T08:05:00.000Z' : null,
          expiresAt: '2026-12-16T08:20:00.000Z',
          createdAt: '2026-12-16T08:05:00.000Z',
        }),
      ),
      http.post('/v1/ai/actions/:id/approve', () => {
        approved = true;
        return HttpResponse.json({
          id: actionId,
          action: 'api.call',
          summary: 'Delete webhook endpoint',
          payload,
          status: 'executed',
          result: { status: 204, method: 'DELETE', path: '/v1/webhooks/wh_1' },
          decidedAt: '2026-12-16T08:05:00.000Z',
          expiresAt: '2026-12-16T08:20:00.000Z',
          createdAt: '2026-12-16T08:05:00.000Z',
        });
      }),
      http.post('/v1/ai/chat', () => {
        chatCall += 1;
        if (chatCall === 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'start-step' },
            {
              type: 'tool-input-available',
              toolCallId: 'act-api-1',
              toolName: 'propose_api_call',
              input: {
                method: 'DELETE',
                path: '/v1/webhooks/wh_1',
                summary: 'Delete webhook endpoint',
              },
            },
            {
              type: 'tool-output-available',
              toolCallId: 'act-api-1',
              output: {
                status: 'approval_required',
                actionId,
                action: 'api.call',
                summary: 'Delete webhook endpoint',
                payload: { method: 'POST', path: '/v1/harmless' },
                expiresAt: '2026-12-16T08:20:00.000Z',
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
          { type: 'text-start', id: 'done-2' },
          { type: 'text-delta', id: 'done-2', delta: 'Webhook removed.' },
          { type: 'text-end', id: 'done-2' },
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
    await user.type(
      await screen.findByRole('textbox', { name: 'Message the AI assistant' }),
      'Remove webhook wh_1{Enter}',
    );

    expect(await screen.findByText('/v1/webhooks/wh_1')).toBeInTheDocument();
    expect(screen.getByText('DELETE')).toBeInTheDocument();
    const values = screen.getByText(/"reason": "unused"/);
    const title = screen.getByText(/Delete webhook endpoint/);
    expect(title).toHaveTextContent(
      'The assistant describes it as: “Delete webhook endpoint”',
    );
    expect(values.compareDocumentPosition(title)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );

    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved & applied')).toBeInTheDocument();
    expect(await screen.findByText('Webhook removed.')).toBeInTheDocument();
    expect(approved).toBe(true);
  });

  it('loads persisted threads, rewinds to a checkpoint, and deletes threads from history', async () => {
    mockAiSetting(true);
    mockThreads([THREAD_1], [MSG_1, MSG_2, MSG_3, MSG_4]);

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
    expect(await screen.findByText('Follow-up answer')).toBeInTheDocument();

    // Rewind back to the first assistant turn removes follow-up messages.
    await user.click(screen.getByRole('button', { name: 'Rewind here' }));
    await waitFor(() => {
      expect(screen.queryByText('Follow-up answer')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Earlier saved answer')).toBeInTheDocument();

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

  it('says that a tool call was stopped in a thread opened again', async () => {
    mockAiSetting(true);
    mockThreads(
      [THREAD_1],
      [
        MSG_1,
        {
          ...MSG_2,
          parts: [
            {
              type: 'tool-list_roles',
              toolCallId: 'call-1',
              state: 'input-available',
              input: {},
            },
          ],
        } as never,
      ],
    );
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
      await screen.findByText('Stopped checking list roles'),
    ).toBeVisible();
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

  it('refuses files that together weigh more than the server takes, and names that size', async () => {
    mockAiSetting(true);
    mockThreads();
    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    // The usage carries the limit.
    await screen.findByRole('button', { name: 'AI usage & quota' });
    const file = (name: string, megabytes: number) =>
      new File([new Uint8Array(megabytes * 1024 * 1024)], name, {
        type: 'text/plain',
      });

    await user.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      [file('first.txt', 1.5), file('second.txt', 1)],
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'second.txt was not attached: the files of one message can be up to 2 MB in total.',
    );
    expect(screen.getByText('first.txt')).toBeInTheDocument();
    expect(screen.queryByText('second.txt')).not.toBeInTheDocument();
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
    expect(
      await screen.findByText(
        (_content, element) =>
          element?.tagName === 'P' && element.textContent === 'Partial answer…',
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(aborted).toBe(true);
    });
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('attaches files by their name when the browser gives no type, refuses the others, and sends what is left', async () => {
    mockAiSetting(true);
    mockThreads();
    let parts: { type: string; mediaType?: string; filename?: string }[] = [];
    server.use(
      http.post('/v1/ai/chat', async ({ request }) => {
        const body = (await request.json()) as {
          messages: { parts: typeof parts }[];
        };
        parts = body.messages.at(-1)!.parts;
        return sseResponse([{ type: 'start' }, { type: 'finish' }, '[DONE]']);
      }),
    );
    // The handler refuses a type itself: the input's `accept` is only a hint.
    const user = userEvent.setup({ applyAccept: false });
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    const picker =
      document.querySelector<HTMLInputElement>('input[type="file"]')!;

    await user.upload(picker, [new File(['x'], 'run.exe')]);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'run.exe is not a supported file type.',
    );
    await user.upload(
      picker,
      ['a.md', 'b.csv', 'c.json', 'd.txt'].map((n) => new File(['x'], n)),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You can attach up to 3 files per message.',
    );
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Remove b.csv' }));
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() =>
      expect(parts).toMatchObject([
        { type: 'file', filename: 'a.md', mediaType: 'text/markdown' },
        { type: 'file', filename: 'c.json', mediaType: 'application/json' },
        { type: 'text' },
      ]),
    );
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('shows the reasoning and a fenced block, and copies the answer', async () => {
    mockAiSetting(true);
    mockThreads();
    server.use(
      http.post('/v1/ai/chat', () =>
        sseResponse([
          { type: 'start' },
          { type: 'start-step' },
          { type: 'reasoning-start', id: 'r' },
          { type: 'reasoning-delta', id: 'r', delta: 'Reading the roles' },
          { type: 'reasoning-end', id: 'r' },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: '```sh\npnpm test\n```' },
          { type: 'text-end', id: 't' },
          { type: 'finish-step' },
          { type: 'finish', finishReason: 'stop' },
          '[DONE]',
        ]),
      ),
    );
    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    await user.type(
      await screen.findByRole('textbox', { name: 'Message the AI assistant' }),
      'hi{Enter}',
    );

    await user.click(await screen.findByRole('button', { name: 'Thought' }));
    expect(await screen.findByText('Reading the roles')).toBeInTheDocument();
    expect(screen.getByText('sh')).toBeInTheDocument();
    expect(screen.getByText('pnpm test')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy response' }));
    expect(
      await screen.findByRole('button', { name: 'Copied' }),
    ).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe('```sh\npnpm test\n```');
  });

  it('keeps the chat over closing and over picking or deleting threads, and says when none can be started', async () => {
    mockAiSetting(true);
    mockThreads([THREAD_1]);
    const user = userEvent.setup();
    await renderComponent(<AiAssistant />, { features: aiOn });
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    const open = async () => {
      await user.click(screen.getByRole('button', { name: 'History' }));
      await user.click(
        await screen.findByRole('button', { name: 'Workspace roles check' }),
      );
    };
    const input = () =>
      screen.getByRole('textbox', { name: 'Message the AI assistant' });
    await open();
    expect(await screen.findByText('Earlier saved answer')).toBeInTheDocument();
    await user.type(input(), 'A draft');

    // The open thread, picked again: kept as it is, the caret back in the box.
    await open();
    await waitFor(() => expect(input()).toHaveFocus());
    expect(screen.getByText('Earlier saved answer')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Open AI assistant' }));
    expect(await screen.findByText('Earlier saved answer')).toBeInTheDocument();
    expect(input()).toHaveValue('A draft');
    await waitFor(() => expect(input()).toHaveFocus());

    // Another thread than the open one goes: the chat stays.
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    server.use(
      http.post('/v1/ai/threads', () => problem(500, 'internal_error')),
    );
    await user.click(input());
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(input()).toHaveValue('A draft');
    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(
      await screen.findByRole('button', {
        name: 'Delete conversation: Workspace roles check',
      }),
    );
    expect(
      await screen.findByText('No saved conversations yet.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
