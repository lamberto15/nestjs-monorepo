import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  rememberDevice,
  rememberedDevice,
} from '@/features/notifications/web-push';
import { renderApp } from '@/test/render-app';
import { problem, server, signedInUser } from '@/test/server';
import { findToast } from '@/test/toast';

async function signOutFromMenu() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: /Ada Lovelace/ }));
  await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
}

describe('signing out', () => {
  it('stays signed in, and says why, when the API fails', async () => {
    server.use(
      http.get('/v1/auth/me', () => HttpResponse.json(signedInUser)),
      http.post('/v1/auth/sign-out', () => problem(503, 'unavailable')),
    );
    const { router, queryClient } = await renderApp('/');
    await signOutFromMenu();
    await findToast('unavailable (test)');
    expect(router.state.location.pathname).toBe('/');
    expect(queryClient.getQueryData(['auth', 'me'])).toEqual(signedInUser);
  });

  it('goes to sign-in when the session was over already (401)', async () => {
    server.use(
      http.get('/v1/auth/me', () => HttpResponse.json(signedInUser)),
      http.post('/v1/auth/sign-out', () => problem(401, 'unauthorized')),
    );
    const { router, queryClient } = await renderApp('/');
    await signOutFromMenu();
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/sign-in'),
    );
    expect(queryClient.getQueryData(['auth', 'me'])).toBeNull();
  });

  describe('with push on in this browser', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(navigator, 'serviceWorker');
      rememberDevice(null);
    });

    it('unsubscribes it and removes its device first', async () => {
      const unsubscribe = vi.fn(async () => true);
      vi.stubGlobal('PushManager', class {});
      vi.stubGlobal('Notification', {});
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          getRegistration: async () => ({
            pushManager: { getSubscription: async () => ({ unsubscribe }) },
          }),
        },
      });
      rememberDevice('dev-1');
      const calls: string[] = [];
      server.use(
        http.get('/v1/auth/me', () => HttpResponse.json(signedInUser)),
        http.delete('/v1/devices/dev-1', () => {
          calls.push('device');
          return new HttpResponse(null, { status: 204 });
        }),
        http.post('/v1/auth/sign-out', () => {
          calls.push('sign-out');
          return new HttpResponse(null, { status: 204 });
        }),
      );
      const { router } = await renderApp('/');
      await signOutFromMenu();
      await waitFor(() =>
        expect(router.state.location.pathname).toBe('/sign-in'),
      );
      expect(unsubscribe).toHaveBeenCalled();
      expect(calls).toEqual(['device', 'sign-out']);
      expect(rememberedDevice()).toBeNull();
    });
  });
});
