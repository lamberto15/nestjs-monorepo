import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { apiPathPattern, appNavigationMatcher } from './pwa-paths.ts';

describe('the service worker navigation denylist', () => {
  // What the API serves itself (docs/ of the API: routes, health,
  // Swagger UI and its documents, signed file links, the socket).
  it.each([
    '/v1/auth/me',
    '/v2/anything',
    '/v10',
    '/v1/exports?format=csv',
    '/health',
    '/api',
    '/api?urls.primaryName=v1',
    '/api-json',
    '/api-yaml',
    '/files',
    '/files?key=abc&signature=def',
    '/files/x',
    '/socket.io/',
    '/.well-known/jwks.json',
  ])('leaves %s to the server', (path) => {
    expect(apiPathPattern.test(path)).toBe(true);
  });

  it.each([
    '/',
    '/sign-in',
    '/api-keys',
    '/api-keys?tab=active',
    '/files-list',
    '/files-list?q=report',
    '/healthy',
    '/v',
    '/vx',
  ])('serves the app shell for %s', (path) => {
    expect(apiPathPattern.test(path)).toBe(false);
  });

  it('matches only same-origin non-API navigations and serializes self-contained', () => {
    const match = (href: string, mode = 'navigate', sameOrigin = true) =>
      appNavigationMatcher({
        request: { mode },
        url: new URL(href, 'https://app.example'),
        sameOrigin,
      });

    expect(match('/settings?tab=security')).toBe(true);
    expect(match('/files?key=abc&signature=def')).toBe(false);
    expect(match('/v1/exports?format=csv')).toBe(false);
    expect(match('/settings', 'cors')).toBe(false);
    expect(match('/settings', 'navigate', false)).toBe(false);
    expect(appNavigationMatcher.toString()).not.toContain('apiPathPattern');
    expect(appNavigationMatcher.toString()).toContain(apiPathPattern.source);
  });
});

describe('the API own paths', () => {
  const names = (source: string) =>
    new Set(source.match(/\(\??:?([^()]*\|[^()]*)\)/)![1]!.split('|'));

  it('are the ones the API page fallback leaves alone (API_PATHS, except assets)', () => {
    const config = readFileSync(
      '../api/src/core/web/web.config.ts',
      'utf8',
    );
    const api = names(config.match(/API_PATHS =\s*\/(.*)\//)![1]!);
    api.delete('assets');
    expect(names(apiPathPattern.source)).toEqual(api);
  });
});
