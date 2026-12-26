import { http, HttpResponse } from 'msw/http';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { unwrap } from '@nestjs-monorepo/api-client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { initI18n } from '@/i18n';
import { api } from '@/lib/api';
import { settleReauthentication } from '@/lib/reauth';
import { createSession } from '@/lib/session';
import { renderApp } from '@/test/render-app';
import { findToast } from '@/test/toast';
import { allFeatures, problem, server, signedInUser } from '@/test/server';

const unavailable = "Two-factor can't be set up on this deployment.";

/** The security page's API for a user without an authenticator. */
function useMfaApi(
  options: {
    features?: 'off' | 'forbidden' | 'on';
    required?: boolean;
    enrollments?: { count: number };
  } = {},
) {
  const enrollments = options.enrollments ?? { count: 0 };
  server.use(
    http.get('/v1/auth/me', () =>
      HttpResponse.json({
        ...signedInUser,
        mfaEnrollmentRequired: options.required ?? false,
      }),
    ),
    http.get('/v1/features', () => {
      if (options.features === 'forbidden') {
        return problem(403, 'mfa_enrollment_required');
      }
      return HttpResponse.json({
        ...allFeatures,
        mfa: options.features !== 'off',
      });
    }),
    http.get('/v1/auth/mfa', () =>
      HttpResponse.json({
        enabled: false,
        remainingRecoveryCodes: 0,
      }),
    ),
    http.post('/v1/auth/mfa/enroll', () => {
      enrollments.count++;
      return HttpResponse.json({
        secret: 'JBSWY3DPEHPK3PXP',
        uri: 'otpauth://totp/acme:ada?secret=JBSWY3DPEHPK3PXP',
      });
    }),
    http.get('/v1/auth/sessions', () => HttpResponse.json({ items: [] })),
    http.get('/v1/auth/identities', () => HttpResponse.json({ items: [] })),
    http.get('/v1/auth/passkeys', () => HttpResponse.json({ items: [] })),
    http.get('/v1/auth/methods', () => HttpResponse.json({})),
  );
  return enrollments;
}

describe('the two-factor section', () => {
  it('offers setting up while the switches are not known (the features call failed)', async () => {
    useMfaApi({ features: 'forbidden' });
    await renderApp('/account/security');
    expect(
      await screen.findByRole('button', { name: 'Set up two-factor' }),
    ).toBeVisible();
    expect(screen.queryByText(unavailable)).toBeNull();
  });

  it('says it is unavailable only when the deployment turned it off', async () => {
    useMfaApi({ features: 'off' });
    await renderApp('/account/security');
    expect(await screen.findByText(unavailable)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Set up two-factor' }),
    ).toBeNull();
  });

  it('leads straight to enrolment when the API says it is required, whatever the features said', async () => {
    const enrollments = useMfaApi({ features: 'forbidden', required: true });
    await renderApp('/account/security');
    expect(
      await screen.findByLabelText('QR code for your authenticator app'),
    ).toBeVisible();
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeVisible();
    expect(screen.queryByText(unavailable)).toBeNull();
    expect(enrollments.count).toBe(1);
  });
});

describe('confirming on a sign-in that is no longer recent', () => {
  // The re-authenticate dialog's request is module state: never left open.
  afterEach(() => act(() => settleReauthentication(false)));

  it('asks who it is: given up, nothing is said; confirmed, the same code is sent again', async () => {
    useMfaApi();
    let recent = false;
    const sent: unknown[] = [];
    server.use(
      http.post('/v1/auth/mfa/confirm', async ({ request }) => {
        sent.push(await request.json());
        return recent
          ? HttpResponse.json({ recoveryCodes: ['aaaa-bbbb', 'cccc-dddd'] })
          : problem(403, 'reauthentication_required', {
              methods: ['password'],
            });
      }),
      http.post('/v1/auth/reauthenticate', () => {
        recent = true;
        return HttpResponse.json({ ok: true });
      }),
    );
    const user = userEvent.setup();
    await renderApp('/account/security');
    await user.click(
      await screen.findByRole('button', { name: 'Set up two-factor' }),
    );
    // Six digits submit by themselves.
    await user.type(
      await screen.findByLabelText('Authentication code'),
      '111111',
    );
    await screen.findByRole('dialog', { name: "Confirm it's you" });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByLabelText('Authentication code')).toHaveValue(''),
    );
    expect(screen.queryByRole('alert')).toBeNull();

    await user.type(screen.getByLabelText('Authentication code'), '222222');
    const dialog = await screen.findByRole('dialog', {
      name: "Confirm it's you",
    });
    await user.type(within(dialog).getByLabelText('Password'), 'secret');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('aaaa-bbbb')).toBeVisible();
    expect(sent).toEqual([
      { code: '111111' },
      { code: '222222' },
      { code: '222222' },
    ]);
  });
});

describe('a 403 mfa_enrollment_required from a query', () => {
  // The global error handler words its toast with the app's own i18n.
  beforeAll(async () => {
    await initI18n();
  });

  it('sends the user to the setup page with an explanation', async () => {
    useMfaApi();
    const { history, queryClient } = await renderApp('/account/preferences');
    // Any query of the shell, answered the way the API restricts the session.
    server.use(
      http.get('/v1/auth/sessions', () =>
        problem(403, 'mfa_enrollment_required'),
      ),
    );
    await queryClient
      .fetchQuery({
        queryKey: ['sessions'],
        queryFn: () => unwrap(api.GET('/v1/auth/sessions')),
      })
      .catch(() => undefined);
    await waitFor(() =>
      expect(history.location.pathname).toBe('/account/security'),
    );
    expect(
      await findToast(
        'You need to set up two-factor authentication before you can continue.',
      ),
    ).toBeVisible();
  });
});

describe('what is shown once, when the session changes under the page', () => {
  // `reset()` is what a tenant switch, another account or an impersonation
  // runs, here or (through the session watcher) in another tab: the page
  // stays mounted, and nothing of the previous session may stay on it.
  it('drops the authenticator secret of an enrolment the previous session began', async () => {
    useMfaApi();
    const user = userEvent.setup();
    const { queryClient } = await renderApp('/account/security');
    await user.click(
      await screen.findByRole('button', { name: 'Set up two-factor' }),
    );
    expect(await screen.findByText('JBSWY3DPEHPK3PXP')).toBeVisible();

    await createSession(queryClient).reset();

    await waitFor(() =>
      expect(screen.queryByText('JBSWY3DPEHPK3PXP')).toBeNull(),
    );
    expect(
      screen.queryByLabelText('QR code for your authenticator app'),
    ).toBeNull();
  });

  it('drops the recovery codes shown to the previous session', async () => {
    useMfaApi();
    server.use(
      http.get('/v1/auth/mfa', () =>
        HttpResponse.json({ enabled: true, remainingRecoveryCodes: 10 }),
      ),
      http.post('/v1/auth/mfa/recovery-codes', () =>
        HttpResponse.json({ recoveryCodes: ['aaaa-bbbb', 'cccc-dddd'] }),
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = await renderApp('/account/security');
    await user.click(
      await screen.findByRole('button', { name: 'New recovery codes' }),
    );
    expect(await screen.findByText('aaaa-bbbb')).toBeVisible();

    await createSession(queryClient).reset();

    await waitFor(() => expect(screen.queryByText('aaaa-bbbb')).toBeNull());
    expect(screen.queryByText('cccc-dddd')).toBeNull();
  });
});
