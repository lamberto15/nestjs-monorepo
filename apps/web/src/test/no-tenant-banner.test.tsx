import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { expect, it } from 'vitest';
import { renderApp } from '@/test/render-app';
import { server, signedInUser } from '@/test/server';

const TEXT = /^You are not in an organization here/;

it('says why the app is empty to somebody without a tenant, and signs out', async () => {
  let signedOut = false;
  server.use(
    http.get('/v1/auth/me', () =>
      signedOut
        ? new HttpResponse(null, { status: 401 })
        : HttpResponse.json({ ...signedInUser, tenant: null }),
    ),
    http.post('/v1/auth/sign-out', () => {
      signedOut = true;
      return new HttpResponse(null, { status: 204 });
    }),
  );
  await renderApp('/');
  expect(await screen.findByText(TEXT)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(
    await screen.findByRole('button', { name: 'Sign in' }),
  ).toBeInTheDocument();
});

it('says nothing to a member', async () => {
  server.use(http.get('/v1/auth/me', () => HttpResponse.json(signedInUser)));
  await renderApp('/');
  await screen.findByRole('navigation', { name: 'Main menu' });
  expect(screen.queryByText(TEXT)).toBeNull();
});
