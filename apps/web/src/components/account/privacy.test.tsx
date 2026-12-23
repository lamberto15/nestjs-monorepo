import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_EXPORTS_KEY,
  exportsRefreshInterval,
} from '@/components/account/privacy-api';
import { confirmsEmail } from '@/components/account/deletion-section';
import { settleReauthentication } from '@/lib/reauth';
import { meQuery } from '@/lib/session';
import { renderApp } from '@/test/render-app';
import { findToast } from '@/test/toast';
import { allFeatures, problem, server, signedInUser } from '@/test/server';

const deletion = {
  requestedAt: '2026-10-20T09:00:00.000Z',
  scheduledFor: '2099-11-03T09:00:00.000Z',
};

/** An account export as `GET /v1/account/exports` lists it. */
const exportItem = (over: Record<string, unknown> = {}) => ({
  id: 'export-0',
  kind: 'export',
  name: 'account',
  format: 'json',
  status: 'completed',
  progress: {},
  createdAt: '2026-10-19T09:00:00.000Z',
  finishedAt: '2026-10-19T09:01:00.000Z',
  expiresAt: '2099-10-26T09:01:00.000Z',
  result: { rows: 7, url: 'https://files.example.com/export-0.json' },
  ...over,
});

/** The API's /v1/account as the page sees it; a write changes what a read brings. */
function useAccountApi(
  options: {
    impersonating?: boolean;
    exports?: Record<string, unknown>[];
    consents?: {
      kind: string;
      version: string;
      acceptedAt: string;
      withdrawnAt?: string | null;
    }[];
  } = {},
) {
  const state = {
    signedIn: true,
    accountReads: 0,
    deletion: null as typeof deletion | null,
    consents: options.consents ?? [],
    consentBodies: [] as unknown[],
    withdrawn: [] as string[],
    withdrawFails: false,
    exportBodies: [] as unknown[],
    deletionBodies: [] as unknown[],
    deletionCalls: 0,
    stepUpFirst: false,
    endSessionOnDeletion: false,
    cancelled: 0,
    exports: (options.exports ?? []) as Record<string, unknown>[],
    exportReads: 0,
  };
  const user = options.impersonating
    ? {
        ...signedInUser.user,
        impersonator: { id: 'admin', email: 'admin@example.com' },
      }
    : signedInUser.user;
  server.use(
    // No socket in these tests: the bell polls its count instead.
    http.get('/v1/features', () =>
      HttpResponse.json({ ...allFeatures, realtime: false }),
    ),
    http.get('/v1/notifications/unread-count', () =>
      HttpResponse.json({ unread: 0 }),
    ),
    http.get('/v1/auth/me', () =>
      state.signedIn
        ? HttpResponse.json({ ...signedInUser, user })
        : problem(401, 'unauthorized'),
    ),
    http.get('/v1/account', () => {
      state.accountReads++;
      return options.impersonating
        ? problem(403, 'not_while_impersonating')
        : HttpResponse.json({
            deletion: state.deletion,
            consents: state.consents,
          });
    }),
    http.post('/v1/account/consents', async ({ request }) => {
      const body = (await request.json()) as { kind: string; version: string };
      state.consentBodies.push(body);
      const saved = {
        ...body,
        acceptedAt: '2026-10-20T10:00:00.000Z',
        withdrawnAt: null,
      };
      state.consents = [
        saved,
        ...state.consents.filter((c) => c.kind !== body.kind),
      ];
      return HttpResponse.json(saved, { status: 201 });
    }),
    http.get('/v1/account/consent-kinds', () =>
      HttpResponse.json({
        items: [
          {
            kind: 'terms',
            version: '2026-01',
            required: true,
            label: 'Terms of service',
            description: 'The rules of using the service.',
          },
          {
            kind: 'privacy',
            version: '2026-01',
            required: true,
            label: 'Privacy policy',
            description: 'How we handle your data.',
          },
          {
            kind: 'marketing',
            version: '2026-01',
            required: false,
            label: 'News and offers by email',
            description: 'Occasional news and offers.',
          },
        ],
      }),
    ),
    http.delete('/v1/account/consents/:kind', ({ params }) => {
      const kind = String(params.kind);
      const consent = state.consents.find(
        (c) => c.kind === kind && !c.withdrawnAt,
      );
      if (!consent) {
        return problem(404, 'not_found');
      }
      if (state.withdrawFails) {
        return problem(409, 'consent_required');
      }
      state.withdrawn.push(kind);
      const saved = { ...consent, withdrawnAt: '2026-10-20T11:00:00.000Z' };
      state.consents = state.consents.map((c) => (c.kind === kind ? saved : c));
      return HttpResponse.json(saved);
    }),
    http.post('/v1/account/export', async ({ request }) => {
      state.exportBodies.push(await request.json());
      state.exports = [
        exportItem({
          id: 'export-1',
          status: 'queued',
          finishedAt: null,
          expiresAt: null,
          result: undefined,
        }),
        ...state.exports,
      ];
      return HttpResponse.json(
        { id: 'export-1', status: 'queued' },
        { status: 202 },
      );
    }),
    // A queued export is done by the third read (the page polls).
    http.get('/v1/account/exports', () => {
      state.exportReads++;
      state.exports = state.exports.map((item) =>
        item.status === 'queued' && state.exportReads > 2
          ? exportItem({
              id: item.id,
              createdAt: item.createdAt,
              result: {
                rows: 42,
                url: `https://files.example.com/${String(item.id)}.json`,
              },
            })
          : item,
      );
      return HttpResponse.json({
        items: state.exports,
        nextCursor: null,
        page: 1,
        nextPage: null,
        pageCount: 1,
        total: state.exports.length,
        totalCapped: false,
      });
    }),
    http.post('/v1/account/deletion', async ({ request }) => {
      state.deletionCalls++;
      const body = await request.json();
      if (state.stepUpFirst && state.deletionCalls === 1) {
        return problem(403, 'reauthentication_required', {
          methods: ['password'],
        });
      }
      state.deletionBodies.push(body);
      state.deletion = deletion;
      if (state.endSessionOnDeletion) {
        state.signedIn = false;
      }
      return HttpResponse.json(deletion);
    }),
    http.delete('/v1/account/deletion', () => {
      state.cancelled++;
      state.deletion = null;
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/v1/auth/reauthenticate', () => HttpResponse.json({ ok: true })),
  );
  return state;
}

async function openDeletion() {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: 'Delete my account…' }),
  );
  const dialog = await screen.findByRole('dialog', {
    name: 'Delete your account?',
  });
  return { user, dialog };
}

describe('the privacy page', () => {
  beforeEach(() => localStorage.clear());
  // The re-authenticate dialog's request is module state: never left open.
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    return act(() => settleReauthentication(false));
  });

  it('lists the exports from the API: ready, running, failed and expired', async () => {
    useAccountApi({
      exports: [
        exportItem({ id: 'ready' }),
        exportItem({
          id: 'running',
          format: 'csv',
          status: 'running',
          progress: { processed: 5 },
          finishedAt: null,
          expiresAt: null,
          result: undefined,
        }),
        exportItem({
          id: 'failed',
          status: 'failed',
          error: 'The worker crashed.',
          result: undefined,
        }),
        exportItem({
          id: 'expired',
          expiresAt: '2026-10-01T09:00:00.000Z',
          result: { rows: 3, url: 'https://files.example.com/expired.json' },
        }),
      ],
    });
    await renderApp('/account/privacy');
    const list = await screen.findByRole('list', { name: 'Your exports' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    // Ready: its row count, its expiry and the download link.
    expect(within(rows[0]!).getByText('7 rows exported.')).toBeVisible();
    expect(within(rows[0]!).getByText(/^Kept until/)).toBeVisible();
    expect(
      within(rows[0]!).getByRole('link', { name: 'Download (json)' }),
    ).toHaveAttribute('href', 'https://files.example.com/export-0.json');
    // Running: progress, no link.
    expect(within(rows[1]!).getByText('CSV')).toBeVisible();
    expect(within(rows[1]!).getByText('Working… 5 rows so far.')).toBeVisible();
    expect(within(rows[1]!).queryByRole('link')).toBeNull();
    // Failed: the reason.
    expect(within(rows[2]!).getByRole('alert')).toHaveTextContent(
      'The worker crashed.',
    );
    // Expired: said so, with no link.
    expect(
      within(rows[3]!).getByText(/^This transfer is no longer kept/),
    ).toBeVisible();
    expect(within(rows[3]!).queryByRole('link')).toBeNull();
  });

  it('cancels an export that waits', async () => {
    const waiting = exportItem({
      status: 'queued',
      finishedAt: null,
      expiresAt: null,
      result: undefined,
    });
    const state = useAccountApi({ exports: [waiting] });
    server.use(
      http.post('/v1/account/exports/export-0/cancel', () => {
        state.exports = [{ ...waiting, status: 'cancelled' }];
        return HttpResponse.json(state.exports[0]);
      }),
    );
    await renderApp('/account/privacy');
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Cancelled.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('says so when there is no export yet', async () => {
    useAccountApi();
    await renderApp('/account/privacy');
    expect(await screen.findByText('No exports yet.')).toBeVisible();
  });

  it('says so when the exports cannot be loaded', async () => {
    useAccountApi();
    server.use(http.get('/v1/account/exports', () => problem(500, 'internal')));
    await renderApp('/account/privacy');
    expect(
      await screen.findByText('The exports could not be loaded.'),
    ).toBeVisible();
  });

  it('keeps the exports shown when a later refresh fails', async () => {
    useAccountApi({ exports: [exportItem()] });
    const { queryClient } = await renderApp('/account/privacy');
    expect(await screen.findByText('7 rows exported.')).toBeVisible();
    server.use(http.get('/v1/account/exports', () => problem(500, 'internal')));
    await act(() =>
      queryClient.invalidateQueries({ queryKey: ACCOUNT_EXPORTS_KEY }),
    );
    expect(screen.queryByText('The exports could not be loaded.')).toBeNull();
    expect(screen.getByText('7 rows exported.')).toBeVisible();
  });

  it('marks a ready export expired when its time comes, without reloading', async () => {
    // Only the clock is faked (msw's and the page's timers stay real): the
    // expiry timer is caught as it is set, the clock jumps past the expiry,
    // and the timer fires. No real waiting, so a slow CI machine cannot
    // let the expiry pass before the link shows.
    vi.useFakeTimers({ toFake: ['Date'] });
    const timers: Array<{ run: () => void; ms: number }> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      run: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      timers.push({ run, ms: ms ?? 0 });
      return realSetTimeout(run, ms, ...rest);
    }) as typeof setTimeout);
    // An odd length, so no other timer of the page can be taken for this one
    // (the clock is frozen, so the timer is set for exactly this long).
    const lifetime = 7 * 60_000 + 321;
    useAccountApi({
      exports: [
        exportItem({
          expiresAt: new Date(Date.now() + lifetime).toISOString(),
        }),
      ],
    });
    await renderApp('/account/privacy');
    expect(
      await screen.findByRole('link', { name: 'Download (json)' }),
    ).toBeVisible();
    expect(screen.queryByText(/^This transfer is no longer kept/)).toBeNull();

    const expiry = timers.find((timer) => timer.ms === lifetime);
    expect(expiry).toBeDefined();
    vi.setSystemTime(Date.now() + lifetime + 1000);
    act(() => expiry!.run());
    expect(
      await screen.findByText(/^This transfer is no longer kept/),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Download (json)' })).toBeNull();
  });

  it('asks again every second while one runs, and before a link lapses while one shows', () => {
    const done = {
      status: 'completed' as const,
      result: { rows: 1, url: 'https://x' },
    };
    expect(exportsRefreshInterval([done, { status: 'running' as const }])).toBe(
      1000,
    );
    expect(exportsRefreshInterval([{ status: 'queued' as const }])).toBe(1000);
    // The link is valid 30 minutes: renewed sooner.
    const renewal = exportsRefreshInterval([done]);
    expect(renewal).toBeGreaterThan(0);
    expect(renewal).toBeLessThan(30 * 60 * 1000);
    // Nothing to renew: failed, or finished without a link.
    expect(exportsRefreshInterval([{ status: 'failed' as const }])).toBe(false);
    expect(exportsRefreshInterval([{ status: 'completed' as const }])).toBe(
      false,
    );
    expect(exportsRefreshInterval([])).toBe(false);
  });

  it('starts an export, then lists it with its progress and download', async () => {
    const api = useAccountApi({ exports: [exportItem()] });
    await renderApp('/account/privacy');
    const user = userEvent.setup();
    expect(await screen.findByText('7 rows exported.')).toBeVisible();
    await user.click(
      await screen.findByRole('button', { name: 'Export my data' }),
    );
    // The request refreshes the list: the new export waits for a worker.
    expect(await screen.findByText('Waiting for a worker…')).toBeVisible();
    expect(api.exportBodies).toEqual([{ format: 'csv' }]);
    // Polled until the worker is done (every second).
    expect(await screen.findByText('42 rows exported.')).toBeVisible();
    expect(
      screen
        .getAllByRole('link', { name: 'Download (json)' })
        .map((a) => a.getAttribute('href')),
    ).toEqual([
      'https://files.example.com/export-1.json',
      'https://files.example.com/export-0.json',
    ]);
    // Nothing is kept in the browser: the API is the history.
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('lists the consents, gives one, and locks what is given', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'terms',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
        },
        {
          kind: 'privacy',
          version: '2025-06',
          acceptedAt: '2025-06-01T08:00:00.000Z',
        },
      ],
    });
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const terms = await screen.findByRole('switch', {
      name: 'Terms of service',
    });
    expect(terms).toHaveAttribute('aria-checked', 'true');
    expect(terms).toHaveAttribute('data-disabled');
    // Both required kinds are in force (one at an older version): both locked.
    expect(
      screen.getAllByText(
        "Required to use the app: it can't be withdrawn here.",
      ),
    ).toHaveLength(2);

    // An older version is still in force (the switch is on, locked as it is
    // required); the current one is accepted with the button.
    const privacy = screen.getByRole('switch', { name: 'Privacy policy' });
    expect(privacy).toHaveAttribute('aria-checked', 'true');
    expect(privacy).toHaveAttribute('data-disabled');
    expect(
      screen.getByText(
        /You accepted version 2025-06 on .*; version 2026-01 is current\./,
      ),
    ).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: 'Accept version 2026-01' }),
    );
    await waitFor(() =>
      expect(api.consentBodies).toEqual([
        { kind: 'privacy', version: '2026-01' },
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Accept version 2026-01' }),
      ).toBeNull(),
    );
    api.consentBodies.length = 0;

    const marketing = screen.getByRole('switch', {
      name: 'News and offers by email',
    });
    expect(marketing).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Not given (version 2026-01).')).toBeVisible();
    await user.click(marketing);
    await waitFor(() =>
      expect(marketing).toHaveAttribute('aria-checked', 'true'),
    );
    expect(api.consentBodies).toEqual([
      { kind: 'marketing', version: '2026-01' },
    ]);
    // Given, the optional consent can be taken back as easily.
    expect(marketing).not.toHaveAttribute('data-disabled');
    expect(screen.getByText('You can withdraw it at any time.')).toBeVisible();
  });

  it('withdraws an optional consent given at an older version', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'marketing',
          version: '2025-06',
          acceptedAt: '2025-06-01T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const marketing = await screen.findByRole('switch', {
      name: 'News and offers by email',
    });
    expect(marketing).toHaveAttribute('aria-checked', 'true');
    expect(marketing).not.toHaveAttribute('data-disabled');
    await user.click(marketing);
    await waitFor(() => expect(api.withdrawn).toEqual(['marketing']));
    await waitFor(() =>
      expect(marketing).toHaveAttribute('aria-checked', 'false'),
    );
  });

  it("offers no withdrawal when the kinds can't be loaded, and retries", async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'terms',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    let failing = true;
    server.use(
      http.get('/v1/account/consent-kinds', () =>
        failing
          ? problem(500, 'internal_error')
          : HttpResponse.json({
              items: [
                {
                  kind: 'terms',
                  version: '2026-01',
                  required: true,
                  label: 'Terms of service',
                  description: 'The rules of using the service.',
                },
              ],
            }),
      ),
    );
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    expect(
      await screen.findByText('The consents could not be loaded.'),
    ).toBeVisible();
    // Without the kinds, nothing held may look like a withdrawable leftover.
    expect(screen.queryByRole('button', { name: /^Withdraw/ })).toBeNull();
    expect(api.withdrawn).toEqual([]);

    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('switch', { name: 'Terms of service' }),
    ).toHaveAttribute('data-disabled');
    expect(screen.queryByRole('button', { name: /^Withdraw/ })).toBeNull();
  });

  it('holds a kind while a request for it is in flight, even after another kind is toggled', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const api = useAccountApi({
      consents: [
        {
          kind: 'marketing',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    server.use(
      http.delete('/v1/account/consents/:kind', async ({ params }) => {
        await gate;
        api.withdrawn.push(String(params.kind));
        return HttpResponse.json({
          kind: String(params.kind),
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: '2026-10-20T11:00:00.000Z',
        });
      }),
    );
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const marketing = await screen.findByRole('switch', {
      name: 'News and offers by email',
    });
    await user.click(marketing);
    await waitFor(() => expect(marketing).toHaveAttribute('data-disabled'));
    // Another kind's request must not free this one.
    await user.click(screen.getByRole('switch', { name: 'Privacy policy' }));
    await waitFor(() =>
      expect(api.consentBodies).toEqual([
        { kind: 'privacy', version: '2026-01' },
      ]),
    );
    expect(marketing).toHaveAttribute('data-disabled');
    await user.click(marketing);
    expect(api.consentBodies).toHaveLength(1);

    release();
    await waitFor(() => expect(api.withdrawn).toEqual(['marketing']));
    await waitFor(() =>
      expect(marketing).toHaveAttribute('aria-checked', 'false'),
    );
    expect(marketing).not.toHaveAttribute('data-disabled');
  });

  it('withdraws an optional consent, and gives it again', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'marketing',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const marketing = await screen.findByRole('switch', {
      name: 'News and offers by email',
    });
    expect(marketing).toHaveAttribute('aria-checked', 'true');
    await user.click(marketing);
    expect(
      await findToast('News and offers by email: withdrawn.'),
    ).toBeVisible();
    expect(api.withdrawn).toEqual(['marketing']);
    await waitFor(() =>
      expect(marketing).toHaveAttribute('aria-checked', 'false'),
    );
    expect(
      screen.getByText(/^Withdrawn .*Switch it on to give it again\.$/),
    ).toBeVisible();

    await user.click(marketing);
    await waitFor(() =>
      expect(marketing).toHaveAttribute('aria-checked', 'true'),
    );
    expect(api.consentBodies).toEqual([
      { kind: 'marketing', version: '2026-01' },
    ]);
  });

  it('shows a consent already withdrawn as off, and keeps a required one locked', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'terms',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
        {
          kind: 'marketing',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: '2026-02-01T08:00:00.000Z',
        },
      ],
    });
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const marketing = await screen.findByRole('switch', {
      name: 'News and offers by email',
    });
    expect(marketing).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/^Withdrawn .*Switch it on/)).toBeVisible();

    const terms = screen.getByRole('switch', { name: 'Terms of service' });
    expect(terms).toHaveAttribute('data-disabled');
    await user.click(terms);
    expect(api.withdrawn).toEqual([]);
  });

  it('reads the kinds from the API and withdraws one it no longer asks for', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'newsletter',
          version: '2025-01',
          acceptedAt: '2025-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
        {
          kind: 'marketing',
          version: '2025-01',
          acceptedAt: '2025-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    server.use(
      http.get('/v1/account/consent-kinds', () =>
        HttpResponse.json({
          items: [
            {
              kind: 'research',
              version: '1',
              required: false,
              label: 'Research studies',
              description: 'Invitations to studies.',
            },
          ],
        }),
      ),
    );
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    expect(
      await screen.findByRole('switch', { name: 'Research studies' }),
    ).toHaveAttribute('aria-checked', 'false');
    expect(
      screen.queryByRole('switch', { name: 'Terms of service' }),
    ).toBeNull();
    expect(screen.getByText('Invitations to studies.')).toBeVisible();

    await user.click(
      screen.getByRole('button', { name: 'Withdraw: newsletter' }),
    );
    await waitFor(() => expect(api.withdrawn).toEqual(['newsletter']));
    // A kind the app has a text for is named with it, an unknown one by itself.
    expect(
      screen.getByRole('button', {
        name: 'Withdraw: News and offers by email',
      }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Withdraw: newsletter' }),
      ).toBeNull(),
    );
  });

  it('tells why a withdrawal failed, and leaves the consent on', async () => {
    const api = useAccountApi({
      consents: [
        {
          kind: 'marketing',
          version: '2026-01',
          acceptedAt: '2026-01-05T08:00:00.000Z',
          withdrawnAt: null,
        },
      ],
    });
    api.withdrawFails = true;
    await renderApp('/account/privacy');
    const user = userEvent.setup();

    const marketing = await screen.findByRole('switch', {
      name: 'News and offers by email',
    });
    await user.click(marketing);
    expect(await findToast('consent_required (test)')).toBeVisible();
    expect(api.withdrawn).toEqual([]);
    expect(marketing).toHaveAttribute('aria-checked', 'true');
  });

  it("won't ask for the deletion until the address is typed", async () => {
    const api = useAccountApi();
    await renderApp('/account/privacy');
    const { user, dialog } = await openDeletion();
    const submit = within(dialog).getByRole('button', {
      name: 'Delete my account',
    });
    expect(submit).toBeDisabled();
    const email = within(dialog).getByLabelText('Type ada@example.com');
    await user.type(email, 'someone@example.com');
    expect(submit).toBeDisabled();
    await user.keyboard('{Enter}');
    await user.clear(email);
    await user.type(email, 'Ada@Example.com');
    expect(submit).toBeEnabled();
    expect(api.deletionCalls).toBe(0);
  });

  it('passes the step-up through, then shows the pending deletion and the mailed link', async () => {
    const api = useAccountApi();
    api.stepUpFirst = true;
    const { queryClient, router } = await renderApp('/account/privacy');
    const { user, dialog } = await openDeletion();
    await user.type(
      within(dialog).getByLabelText('Type ada@example.com'),
      'ada@example.com',
    );
    await user.type(within(dialog).getByLabelText('Password'), 'secret');
    await user.click(
      within(dialog).getByRole('button', { name: 'Delete my account' }),
    );

    const reauth = await screen.findByRole('dialog', { name: /confirm/i });
    await user.type(within(reauth).getByLabelText(/Password/), 'secret');
    await user.click(within(reauth).getByRole('button', { name: /Confirm/ }));

    // Sent again after the step-up, with the same body.
    await waitFor(() =>
      expect(api.deletionBodies).toEqual([{ password: 'secret' }]),
    );
    expect(api.deletionCalls).toBe(2);
    expect(
      await screen.findByText(/Your account will be deleted on .*\.$/, {
        selector: '[data-slot="alert-title"]',
      }),
    ).toBeVisible();
    expect(
      screen.getByText(/We emailed ada@example.com a link to cancel it/),
    ).toBeVisible();
    // The API keeps the session until the deletion is carried out.
    expect(router.state.location.pathname).toBe('/account/privacy');
    expect(queryClient.getQueryData(meQuery.queryKey)).not.toBeNull();
    // Nor does the password stay in the mutation cache.
    await waitFor(() =>
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((m) => m.state.variables),
        ),
      ).not.toContain('secret'),
    );

    // Keeping the account cancels it.
    await user.click(screen.getByRole('button', { name: 'Keep my account' }));
    expect(
      await screen.findByRole('button', { name: 'Delete my account…' }),
    ).toBeVisible();
    expect(api.cancelled).toBe(1);
  });

  it('shows the password refused on its own, nothing scheduled', async () => {
    const api = useAccountApi();
    server.use(
      http.post('/v1/account/deletion', () =>
        problem(400, 'validation_failed', {
          errors: [{ path: 'password', message: 'Required.' }],
        }),
      ),
    );
    await renderApp('/account/privacy');
    const { user, dialog } = await openDeletion();
    await user.type(
      within(dialog).getByLabelText('Type ada@example.com'),
      'ada@example.com',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Delete my account' }),
    );
    expect(await within(dialog).findByText('Required.')).toBeVisible();
    expect(api.deletion).toBeNull();
  });

  it('clears the session when the API ended it', async () => {
    const api = useAccountApi();
    api.endSessionOnDeletion = true;
    const { queryClient, router } = await renderApp('/account/privacy');
    const { user, dialog } = await openDeletion();
    await user.type(
      within(dialog).getByLabelText('Type ada@example.com'),
      'ada@example.com',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Delete my account' }),
    );
    // No password typed: the body names none (a passwordless account).
    await waitFor(() => expect(api.deletionBodies).toEqual([{}]));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/sign-in'),
    );
    expect(queryClient.getQueryData(meQuery.queryKey)).toBeNull();
    expect(queryClient.getQueryData(['account'])).toBeUndefined();
  });

  it('says a deletion past its date is due, not that it will be on that day', async () => {
    const api = useAccountApi();
    api.deletion = { ...deletion, scheduledFor: '2020-01-01T09:00:00.000Z' };
    await renderApp('/account/privacy');
    expect(
      await screen.findByText(/was due to be deleted on .* not deleted yet\.$/),
    ).toBeVisible();
    expect(screen.queryByText(/We emailed/)).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Keep my account' }),
    ).toBeVisible();
  });

  it('offers nothing while impersonating', async () => {
    const api = useAccountApi({ impersonating: true });
    await renderApp('/account/privacy');
    expect(
      await screen.findByText(
        'While acting as someone, their data, consents and account deletion stay theirs.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Export my data' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Delete my account…' }),
    ).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(api.accountReads).toBe(0);
  });
});

describe('confirmsEmail', () => {
  it('compares addresses case aside, never a part of one', () => {
    expect(confirmsEmail(' Ada@Example.com ', 'ada@example.com')).toBe(true);
    expect(confirmsEmail('ada@example.co', 'ada@example.com')).toBe(false);
    expect(confirmsEmail('', 'ada@example.com')).toBe(false);
  });
});

describe("the deletion mail's cancel link", () => {
  it('cancels only when the button is pressed, with the token', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post('/v1/account/deletion/cancel', async ({ request }) => {
        bodies.push(await request.json());
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await renderApp('/cancel-deletion?token=abc.def');
    const button = await screen.findByRole('button', {
      name: 'Cancel the deletion',
    });
    // A mail scanner that opens the link cancels nothing.
    expect(bodies).toEqual([]);
    await userEvent.setup().click(button);
    expect(
      await screen.findByText('The deletion is cancelled: your account stays.'),
    ).toBeVisible();
    expect(bodies).toEqual([{ token: 'abc.def' }]);
  });
});
