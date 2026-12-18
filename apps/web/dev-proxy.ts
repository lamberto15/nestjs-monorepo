import type { ProxyOptions } from 'vite';
import { versionSegment } from './pwa-paths.ts';

/**
 * What the dev server (`server.proxy`) and `vite preview` (`preview.proxy`)
 * send to the API, so the browser has one origin, as when the API
 * serves the built app in production. `api` is the API's address. Vite matches
 * a key as a string prefix of the URL, looser than the whole segments of
 * pwa-paths.ts.
 */
export function devProxy(api: string) {
  return {
    // `autoRewrite`: an attachment's download (and a thumbnail or preview of
    // an image: `?rendition=`) answers 302 to a signed link on the API's own
    // URL (`APP_URL`, http://localhost:3000 by default), another origin than
    // this page. An `<img>` can't load that: the API's
    // `Cross-Origin-Resource-Policy: same-origin` refuses it. The proxy
    // rewrites such a redirect's host to the page's, and `/files` below
    // sends it on (apps/api/src/modules/attachments/README.md).
    // `^`: a regular expression, so a `/v2` is proxied as `/v1` is.
    [`^/${versionSegment}([/?]|$)`]: { target: api, autoRewrite: true },
    '/health': api,
    // The local disk's signed links (`STORAGE_DRIVER=local`). With S3 the
    // redirect leaves for the bucket, and nothing here changes it.
    '/files': api,
    '/socket.io': { target: api, ws: true },
    // Swagger UI (`/api`) and its documents, whole segments only: `/api-keys`
    // is the web app's own page. A key starting with `^` is a regular expression.
    '^/api(-json|-yaml)?([/?]|$)': api,
  } satisfies Record<string, string | ProxyOptions>;
}
