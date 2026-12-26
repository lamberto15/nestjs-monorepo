import { http, HttpResponse } from 'msw/http';
import { setupServer } from 'msw/node';
import type { Features, Me, Methods } from '@/lib/session';

// The API as the tests see it (msw intercepts the client's fetch). Each
// test overrides what it needs with server.use().

export const signedInUser: Me = {
  user: {
    kind: 'user',
    id: '0199a3f2-0000-7000-8000-000000000001',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    emailVerified: true,
    locale: null,
    timezone: null,
    tenantId: '0199a3f2-0000-7000-8000-0000000000aa',
  },
  tenant: {
    id: '0199a3f2-0000-7000-8000-0000000000aa',
    slug: 'acme',
    name: 'Acme',
    operator: true,
  },
  mfaEnabled: false,
  hasPassword: true,
  mfaEnrollmentRequired: false,
  onboardingRequired: null,
  session: null,
  avatarUrl: null,
  authentication: {
    via: 'session',
    method: 'password',
    provider: null,
    mfa: false,
    authenticatedAt: '2026-10-17T09:00:00.000Z',
    recentUntil: '2026-10-17T09:10:00.000Z',
  },
  can: {},
};

export const allMethods: Methods = {
  password: true,
  signUp: true,
  tenantSignUp: false,
  magicLink: true,
  passkeys: false,
  providers: ['google'],
  captcha: null,
};

export const allFeatures: Features = {
  realtime: true,
  webhooks: true,
  // capability:reports begin
  reports: true,
  // capability:reports end
  // capability:usage begin
  usage: true,
  // capability:usage end
  impersonation: false,
  mfa: true,
  apiClients: true,
  passkeys: true,
  signUp: false,
  magicLink: true,
  // capability:documents begin
  documents: true,
  // capability:documents end
  presignedUploads: false,
  // capability:ai begin
  ai: true,
  // capability:ai end
  exchangeRates: true,
  mode: 'normal',
  tenancy: 'multi',
  locales: ['en'],
};

export const problem = (status: number, code: string, extra: object = {}) =>
  HttpResponse.json(
    { status, code, detail: `${code} (test)`, ...extra },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );

export const handlers = [
  // capability:client-errors begin
  // report-error.ts's `send`: any test that triggers an error report (a
  // thrown render, an unhandled rejection) must not also need a handler for it.
  http.post('/v1/client-errors', () => new HttpResponse(null, { status: 204 })),
  // capability:client-errors end
  http.get('/v1/auth/me', () => problem(401, 'unauthorized')),
  // Asked when the user menu opens; no build is named in tests.
  http.get('/version.json', () => HttpResponse.json({ sha: '', version: '' })),
  http.get('/health/version', () =>
    HttpResponse.json({ sha: '', version: '' }),
  ),
  http.get('/v1/auth/methods', () => HttpResponse.json(allMethods)),
  http.get('/v1/features', () => HttpResponse.json(allFeatures)),
  http.get('/v1/settings', () => HttpResponse.json({ items: [] })),
  // capability:favorites begin
  // The sidebar's favorites, asked on every signed-in page: none, unless a test says so.
  http.get('/v1/favorites', () => HttpResponse.json({ items: [] })),
  // capability:favorites end
  // The work surfaces (the inbox, revisions and presence READMEs in
  // apps/api/src/modules), asked on every signed-in page and record: an empty
  // inbox and history, nobody else on the record.
  // capability:inbox begin
  http.get('/v1/inbox', () =>
    HttpResponse.json({ items: [], nextCursor: null }),
  ),
  // capability:inbox end
  // capability:recents begin
  http.get('/v1/recents', () => HttpResponse.json({ items: [] })),
  http.post('/v1/recents', async ({ request }) =>
    HttpResponse.json({
      id: '0199a3f2-0000-7000-8000-00000000f001',
      ...((await request.json()) as object),
      viewedAt: new Date().toISOString(),
    }),
  ),
  // capability:recents end
  // capability:presence begin
  http.get('/v1/presence/:subject/:recordId', () =>
    HttpResponse.json({ items: [] }),
  ),
  http.put('/v1/presence/:subject/:recordId', () =>
    HttpResponse.json({ items: [] }),
  ),
  http.delete(
    '/v1/presence/:subject/:recordId',
    () => new HttpResponse(null, { status: 204 }),
  ),
  // capability:presence end
  // capability:approvals begin
  // The sidebar's approvals badge asks for its count on every signed-in page.
  http.get('/v1/approvals', () =>
    HttpResponse.json({ items: [], nextCursor: null, total: 0 }),
  ),
  // capability:approvals end
  // capability:branding begin
  // The tenant's branding (apps/api/src/modules/branding/README.md), read on
  // every signed-in page: none, unless a test says so.
  http.get('/v1/branding', () =>
    HttpResponse.json({
      primaryColor: null,
      darkPrimaryColor: null,
      mailFromName: null,
      logoUrl: null,
      darkLogoUrl: null,
      locked: false,
      canEdit: false,
    }),
  ),
  // The brand of the host, read on every page before sign-in: the app's own (none), unless a test says so.
  http.get('/v1/branding/host', () =>
    HttpResponse.json({
      primaryColor: null,
      darkPrimaryColor: null,
      mailFromName: null,
      logoUrl: null,
      darkLogoUrl: null,
    }),
  ),
  // capability:branding end
  // The dashboard's unread-notifications card asks on the home page.
  http.get('/v1/notifications', () =>
    HttpResponse.json({ items: [], nextCursor: null }),
  ),
  http.get('/v1/auth/tenants', () =>
    HttpResponse.json({
      items: [
        {
          id: signedInUser.tenant!.id,
          slug: 'acme',
          name: 'Acme',
          current: true,
        },
      ],
    }),
  ),
];

export const server = setupServer(...handlers);
