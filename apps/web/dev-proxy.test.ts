import { describe, expect, it } from 'vitest';
import { devProxy } from './dev-proxy.ts';

// As Vite matches: a key starting with `^` is a regular expression, any other a prefix.
const proxied = (url: string) =>
  Object.keys(devProxy('http://api')).some((key) =>
    key.startsWith('^') ? new RegExp(key).test(url) : url.startsWith(key),
  );

describe('the dev proxy', () => {
  it('sends Swagger UI and its documents to the API, not the web app’s /api-keys', () => {
    for (const url of [
      '/api',
      '/api/',
      '/api/swagger-ui.css',
      '/api-json',
      '/api-yaml',
      '/api?x=1',
      '/v1/me',
      '/v2/me',
    ]) {
      expect(proxied(url), url).toBe(true);
    }
    for (const url of ['/api-keys', '/apis', '/settings']) {
      expect(proxied(url), url).toBe(false);
    }
  });
});
