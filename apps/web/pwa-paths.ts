/** A versioned route's first segment (`v1`, `v2`...): the dev proxy uses it too. */
export const versionSegment = String.raw`v\d+`;

/**
 * The paths the service worker must never answer with the app shell: the ones
 * the API serves itself, on the same origin as the app. A same-origin
 * navigation to one of them (an export or attachment link, a PDF preview, the
 * OpenAPI document) must reach the server, not `index.html`.
 *
 * Whole path segments, no bare prefixes: `api` is Swagger UI, and `api-json`
 * and `api-yaml` its documents, but `/api-keys` is the web app's own page.
 * A segment may end at `/`, `?` (query string, e.g. `/files?key=…&signature=…`)
 * or end of string. pwa-paths.test.ts checks it, and that it names the same
 * paths as the API's `API_PATHS` (core/web/web.config.ts).
 */
export const apiPathPattern = new RegExp(
  String.raw`^/(${versionSegment}|health|api|api-json|api-yaml|files|socket\.io|\.well-known)([/?]|$)`,
);

/**
 * Workbox `urlPattern` for app-shell navigations: same-origin navigations
 * outside `apiPathPattern`. `toString` inlines `apiPathPattern` so
 * `workbox-build` emits a self-contained matcher into `dist/sw.js`.
 */
export const appNavigationMatcher = Object.assign(
  ({
    request,
    url,
    sameOrigin,
  }: {
    request: { mode: string };
    url: Pick<URL, 'pathname' | 'search'>;
    sameOrigin: boolean;
  }) =>
    sameOrigin &&
    request.mode === 'navigate' &&
    !apiPathPattern.test(url.pathname + url.search),
  {
    toString: () =>
      `({ request, url, sameOrigin }) => sameOrigin && request.mode === 'navigate' && !${apiPathPattern.toString()}.test(url.pathname + url.search)`,
  },
);
