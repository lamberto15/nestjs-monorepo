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

const aiOn: Partial<Features> = { ai: true };

describe('AiAssistant', () => {
  it('stays hidden when the server has no AI provider or ai.enabled is off', async () => {
    mockAiSetting(true);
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

  it('streams assistant replies with tool activity and lets the user clear the chat', async () => {
    mockAiSetting(true);
    server.use(
      http.post('/v1/ai/chat', () =>
        sseResponse([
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
          { type: 'text-delta', id: 'text-0', delta: 'You have the ' },
          { type: 'text-delta', id: 'text-0', delta: 'Administrator role.' },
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
    expect(
      await screen.findByRole('heading', { name: 'AI assistant' }),
    ).toBeInTheDocument();

    const input = screen.getByRole('textbox', {
      name: 'Message the AI assistant',
    });
    await user.type(input, 'What roles exist?{Enter}');

    expect(await screen.findByText('What roles exist?')).toBeInTheDocument();
    expect(
      await screen.findByText('You have the Administrator role.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Checked list roles')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('What roles exist?')).not.toBeInTheDocument();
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
