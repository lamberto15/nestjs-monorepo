import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { readEnv } from '../config/env.js';
import { list, optional } from '../config/env.helpers.js';

/** Device features the page locks down by default and `WEB_ALLOW_FEATURES` may open to `(self)`. */
export const ALLOWABLE_WEB_FEATURES = [
  'camera',
  'microphone',
  'geolocation',
  'payment',
  'usb',
] as const;

export type AllowableWebFeature = (typeof ALLOWABLE_WEB_FEATURES)[number];

const featureSet = new Set<string>(ALLOWABLE_WEB_FEATURES);

export const schema = z.object({
  /**
   * The folder of the built web app (`apps/web/dist`: its `index.html`),
   * served on every path the API doesn't own. Unset, the API serves no web
   * app. The image sets it.
   */
  WEB_ROOT: optional(),
  /**
   * Other origins the web app may load files from and send them to
   * (`https://files.example.com`, comma-separated): the bucket's, when
   * browsers upload and download there directly (STORAGE_DRIVER=s3). Images,
   * audio and video of theirs are shown too (`img-src`, `media-src` in CSP).
   */
  WEB_FILES_ORIGINS: list(),
  /**
   * Additional origins the web app may connect to (`connect-src` in CSP,
   * comma-separated, e.g. `wss://rtc.example.com,https://api.example.com`).
   * Unlike `WEB_FILES_ORIGINS`, these are not added to
   * `img-src` or `media-src`.
   */
  WEB_CONNECT_ORIGINS: list(),
  /**
   * Browser device features the web app may use on its own origin
   * (`Permissions-Policy: <feature>=(self)`, comma-separated). Allowed values:
   * `camera`, `microphone`, `geolocation`, `payment`, `usb`. Empty by default
   * (every one locked to `()`).
   */
  WEB_ALLOW_FEATURES: list().refine(
    (values) => values.every((value) => featureSet.has(value)),
    `Each entry must be one of: ${ALLOWABLE_WEB_FEATURES.join(', ')}.`,
  ),
  /**
   * Where to report a vulnerability, published at
   * `/.well-known/security.txt` (RFC 9116): an address
   * (`security@example.com`) or a `https://` page. Unset, there is none (404).
   */
  SECURITY_CONTACT: optional().refine(
    (value) =>
      value === undefined ||
      /^https:\/\/\S+$/.test(value) ||
      /^(?:mailto:)?[^\s@]+@[^\s@]+$/.test(value),
    'An email address or an https:// URL.',
  ),
  /**
   * When security.txt says it goes stale (ISO 8601, `2027-06-30T00:00:00Z`):
   * a date you will renew it by. Unset: always 180 days ahead.
   */
  SECURITY_TXT_EXPIRES: optional().refine(
    (value) => value === undefined || !Number.isNaN(Date.parse(value)),
    'An ISO 8601 date and time.',
  ),
});

export const webConfig = registerAs('web', () => {
  const env = readEnv(schema);
  return {
    root: env.WEB_ROOT,
    filesOrigins: env.WEB_FILES_ORIGINS,
    connectOrigins: env.WEB_CONNECT_ORIGINS,
    allowFeatures: env.WEB_ALLOW_FEATURES as AllowableWebFeature[],
    securityContact: env.SECURITY_CONTACT,
    securityTxtExpires: env.SECURITY_TXT_EXPIRES,
  };
});

/**
 * The paths the API owns, which never fall back to the web app's page:
 * the versioned routes and the unversioned ones (`VERSION_NEUTRAL`
 * controllers, Swagger UI, the sockets). A new unversioned route is added
 * here, or its GET answers the web app's page and Nestrix leaves its requests
 * out (core/observability).
 */
export const API_PATHS =
  /^\/(?:v\d+|health|api|api-json|api-yaml|files|socket\.io|\.well-known|assets)(?:\/|$)/;
