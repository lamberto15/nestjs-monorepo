# Web app

The API serves the built web app from its own origin. You run one image with one origin, and need no reverse proxy for the pages.

## What it does

- **Files:** the API serves the files of `WEB_ROOT` (the built `apps/web/dist`). Without it, the API serves no web app.
- **Pages:** every other GET the API does not own answers `index.html`, so a page of the app opens on reload.
- **API paths:** `/v1` and every other version, `/health`, `/api`, `/api-json`, `/api-yaml`, `/files`, `/socket.io` and `/.well-known` never answer the page.
- **Missing assets:** a missing file under `/assets` is a 404, not the page.
- **Caching:** `/assets/*` is cached for a year as immutable. Everything else is `no-cache`, so a deploy shows at the next load.
- **Content Security Policy:** HTML pages get their own policy. Scripts come from this origin and Cloudflare Turnstile.
- **Files and connections:** images, audio and video come from this origin and `WEB_FILES_ORIGINS`. Connections may also go to `WEB_CONNECT_ORIGINS`.
- **Other headers:** pages get `X-Frame-Options: DENY` and a `Permissions-Policy`. Passkeys stay allowed for this origin.
- **API responses** keep the stricter default headers of the HTTP layer.
- **security.txt:** `/.well-known/security.txt` (RFC 9116) tells people where to report a vulnerability. It works with or without `WEB_ROOT`.

HTTPS and certificates are the host's job. In development, `pnpm dev` runs Vite, which proxies the API.

## Use it

Build the web app and point `WEB_ROOT` at it. The Docker image already does.

If you add a route with no version prefix, add its path to `API_PATHS` in `web.config.ts`. Otherwise its GET answers the web app's page, and its requests are in no trace.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /.well-known/security.txt` | Anyone | The contact, an `Expires` date and `Preferred-Languages: en`, cached for a day. 404 when no contact is set. |

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `WEB_ROOT` | none (no web app; the image sets it) | Folder of the built web app. |
| `WEB_FILES_ORIGINS` | none | Comma-separated origins to load files from and send them to, such as a bucket used directly by browsers. |
| `WEB_CONNECT_ORIGINS` | none | Comma-separated origins added to `connect-src` only, such as `wss://rtc.example.com`. |
| `WEB_ALLOW_FEATURES` | none (all locked) | Device features this origin may use: `camera`, `microphone`, `geolocation`, `payment`, `usb`. |
| `SECURITY_CONTACT` | none (no security.txt) | An email address or an `https://` page for vulnerability reports. |
| `SECURITY_TXT_EXPIRES` | 180 days ahead | ISO 8601 date at which security.txt goes stale. |

## Limits

- An address in `SECURITY_CONTACT` is published as `mailto:`.
- An unknown value in `WEB_ALLOW_FEATURES`, or a malformed contact or date, stops the start.
