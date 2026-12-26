import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reloadForBuildUpdate } from '@/lib/sw-update';
import { renderComponent } from '@/test/render-component';
import { server } from '@/test/server';
import { AiAssistant } from './ai-assistant';

// The build this tab started with is gone (a deploy since), the drawer's file with it.
vi.mock('./ai-assistant-drawer', () =>
  Promise.reject(new TypeError('Failed to fetch dynamically imported module')),
);
vi.mock('@/lib/sw-update', () => ({ reloadForBuildUpdate: vi.fn() }));

describe('the AI assistant whose file is gone', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says so in its drawer, offers a reload, and leaves the page as it was', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    server.use(
      http.get('/v1/settings', () => HttpResponse.json({ items: [] })),
    );
    const user = userEvent.setup();
    await renderComponent(
      <>
        <input aria-label="Draft" />
        <AiAssistant />
      </>,
      { features: { ai: true } },
    );
    const draft = screen.getByRole('textbox', { name: 'Draft' });
    await user.type(draft, 'Typed');
    await user.click(
      await screen.findByRole('button', { name: 'Open AI assistant' }),
    );
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('alert')).toHaveTextContent(
      'This part of the page could not be loaded.',
    );
    expect(reloadForBuildUpdate).not.toHaveBeenCalled();
    await user.click(within(drawer).getByRole('button', { name: 'Reload' }));
    expect(reloadForBuildUpdate).toHaveBeenCalledOnce();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(draft).toBeInTheDocument();
    expect(draft).toHaveValue('Typed');
  });
});
