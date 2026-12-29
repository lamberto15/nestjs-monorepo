import type { IncomingMessage } from 'node:http';
import {
  type INestApplication,
  type NestApplicationOptions,
  RequestMethod,
  VERSION_NEUTRAL,
  VersioningType,
} from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  VERSION_METADATA,
} from '@nestjs/common/constants.js';
import type { ConfigType } from '@nestjs/config';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { type NestNodeApplication, NodeAdapter } from '@nestjs/platform-node';
import { json as jsonBodyParser } from '@nestjs/platform-node/body-parser/body-parser.js';
import compression from 'compression';
import { ApiCatalogService } from './api-catalog.service.js';
import {
  JSON_BODY_LIMIT,
  JSON_BODY_LIMIT_METADATA,
  refuseDeepJson,
} from './body-limit.js';
import { readEnv } from '../config/env.js';
import {
  DEFAULT_TRUSTED_PROXIES,
  httpConfig,
  schema as httpSchema,
} from './http.config.js';
import { InternalApiInvoker } from './internal-api-invoker.service.js';
import { assignRequestId } from './request-id.js';
import { recordMatchedRoutes } from './route-key.js';

/** The response headers a browser app on CORS_ORIGINS may read (`Access-Control-Expose-Headers`). */
export const CORS_EXPOSED_HEADERS = [
  'X-Request-Id',
  'Retry-After',
  'Content-Language',
  'ETag',
  'Location',
  'Idempotent-Replayed',
] as const;

/** The longest path parameter a route matches, in characters (decoded). */
export const MAX_PARAM_LENGTH = 2048;

/**
 * The HTTP server: Nest's native `node:http` adapter (@nestjs/platform-node),
 * which main.ts and the e2e tests both create the app with. Its settings are
 * constructor options, so they can't be applied to an app afterwards.
 *
 * Behind a proxy: the client's address (rate limits, audit) comes from
 * X-Forwarded-For, trusted from TRUST_PROXY's addresses only (loopback and
 * private networks when unset). Addresses, never a hop count: the adapter
 * trusts no proxy for a number (it can't tell a proxy from a client sending
 * its own header). Read here, not from the config module: the adapter is
 * made before the app.
 */
export function createHttpAdapter() {
  const { TRUST_PROXY } = readEnv(httpSchema.pick({ TRUST_PROXY: true }));
  const adapter = new NodeAdapter({
    trustProxy: TRUST_PROXY.length > 0 ? TRUST_PROXY : DEFAULT_TRUSTED_PROXIES,
    // A path parameter longer than this is a 414 (the adapter's default is
    // 100): the one-click unsubscribe link carries a signed JWT in its path,
    // a few hundred characters.
    maxParamLength: MAX_PARAM_LENGTH,
  });
  recordMatchedRoutes(adapter.getInstance());
  // The JSON parser's SyntaxError (an http-error, 400) reaches the filter as
  // it is: the adapter would make it a BadRequestException carrying the
  // parser's message, which quotes the body. ProblemDetailsFilter answers it
  // with the status's own words, as every other parser error.
  const mapException = adapter.mapException.bind(adapter);
  adapter.mapException = (error: unknown) =>
    error instanceof SyntaxError && 'statusCode' in error
      ? error
      : mapException(error);
  return adapter;
}

/** The options main.ts and the e2e tests both create the app with. */
export const APP_OPTIONS = {
  // Signed webhooks are verified on the bytes that were signed.
  rawBody: true,
  // Of two routes with one method and path, Nest would keep the first and
  // say nothing: the app does not start instead, and names them.
  routeConflictPolicy: { duplicate: 'error' },
} satisfies NestApplicationOptions;

/**
 * Routes another website's page must be able to post to, which the CSRF
 * protection would refuse: the module that owns one adds it here when its
 * file loads (iam/sso: a SAML identity provider posts the sign-in to the
 * assertion consumer route). Keyed, so a second app in one process (tests)
 * replaces the entry. Each such route authenticates the post itself.
 */
export const csrfExclusions = new Map<
  string,
  { path: string; method: RequestMethod; version?: string }
>();

/**
 * Routes the page of any website may call: with a token of its own in
 * `Authorization` (one its server asked for), never with the user's cookie.
 * CORS_ORIGINS is the opposite: a few websites, known in advance, trusted
 * with the cookie everywhere. The module that owns them adds their path when
 * its file loads (`{ path: 'widgets', version: '1' }`: `/v1/widgets` and all
 * below it). Keyed, as csrfExclusions. Each such route refuses the cookie
 * itself; which websites a tenant lets in is the module's own rule.
 */
export const crossOriginRoutes = new Map<
  string,
  { path: string; version: string }
>();

/**
 * What a module must set on the app itself before it listens, which no
 * provider can (modules/realtime: the socket.io adapter, read when the app
 * initializes): the module adds it here when its file loads, and main.ts
 * runs them all, so main.ts names no module. Keyed, as csrfExclusions.
 */
export const appSetups = new Map<string, (app: INestApplication) => void>();

/**
 * The HTTP conventions applied to the app itself (main.ts and the e2e tests
 * call it before `init()`): keep-alive timeouts, request ids, the JSON body limit, security
 * headers, compression, CORS, CSRF and URI versioning. The global filter and
 * validation pipe come with HttpConventionsModule, which must be imported:
 * this reads its configuration.
 */
export function setupHttp(app: NestNodeApplication) {
  const config = app.get<ConfigType<typeof httpConfig>>(httpConfig.KEY, {
    strict: false,
  });
  const origins = config.corsOrigins;
  const openRoutes = [...crossOriginRoutes.values()];

  // Idle connections outlive the load balancer's, so it never reuses one
  // Node just closed (a 502); headers must be allowed a little longer still.
  const server = app.getHttpServer();
  server.keepAliveTimeout = config.keepAliveTimeoutMs;
  server.headersTimeout = config.keepAliveTimeoutMs + 1000;

  // First of all: every response, a body parser's error or a CSRF refusal
  // included, carries its id.
  app.use(assignRequestId);

  // The security headers, CORS and CSRF before the body parsers: a parser's
  // error (a 400, a 413) skips every middleware after it, and a cross-site
  // write is refused before its body is read.
  // HSTS, nosniff, a strict CSP (Swagger UI's assets are served from this
  // origin, so it works with the default policy)...
  app.useSecurityHeaders({
    // Two years, subdomains included: the app is only ever served over HTTPS.
    strictTransportSecurity: { maxAge: 63072000, includeSubDomains: true },
    // Plain-HTTP development would otherwise have Swagger UI's assets upgraded to https://.
    ...(!config.production && {
      contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
    }),
  });

  // Browser apps on other origins (CORS_ORIGINS) may call the API with the
  // session cookie, and any website's page the open routes without it.
  // Same-origin apps need nothing.
  if (origins.length > 0 || openRoutes.length > 0) {
    const readable = { exposedHeaders: [...CORS_EXPOSED_HEADERS], maxAge: 600 };
    const listed = { ...readable, origin: origins, credentials: true };
    const open = { ...readable, origin: '*' };
    const openPaths = openRoutes.map(
      ({ path, version }) => new RegExp(`^/v${version}/${path}(?:[/?]|$)`),
    );
    app.enableCors(
      (
        { headers, url = '' }: IncomingMessage,
        done: (error: null, options: typeof listed | typeof open) => void,
      ) => {
        const known = origins.includes(headers.origin ?? '');
        const isOpen = !known && openPaths.some((path) => path.test(url));
        done(null, isOpen ? open : listed);
      },
    );
  }

  // Refuses writes from other websites' pages with a 403 on every route.
  // curl, API clients' systems and webhooks send no Origin or Sec-Fetch-Site
  // and are unaffected. CORS_ORIGINS may write, and anyone on the open routes.
  app.enableCsrfProtection({
    trustedOrigins: origins,
    exclude: [
      ...csrfExclusions.values(),
      ...openRoutes.flatMap(({ path, version }) =>
        [path, `${path}/*rest`].map((below) => ({
          path: below,
          version,
          method: RequestMethod.ALL,
        })),
      ),
    ],
  });

  // Per-route JSON body limits (`@JsonBodyLimit()`, body-limit.ts) must run
  // before the global 100 KB parser below: once a route's parser sets
  // `req.body`, the global parser skips it.
  mountRouteJsonBodyLimits(app);

  // JSON bodies: up to JSON_BODY_LIMIT (body-limit.ts), then 413
  // payload_too_large. Registered here, Nest's own JSON parser is skipped.
  // Not with useBodyParser(), which takes no `verify` beside `rawBody`.
  app.use(
    jsonBodyParser({
      type: JSON_TYPES,
      limit: JSON_BODY_LIMIT,
      verify: verifyJson,
    }),
  );

  // HTML form posts: SAML's HTTP-POST binding (the assertion consumer
  // service, iam/sso), a signed assertion of a few KB, and Twilio's inbound
  // SMS (modules/messaging), about 20 fields, more with media. Past the
  // limit the parser answers 413. Registered here, the adapter's own
  // (extended, 1000 parameters) is skipped.
  app.useBodyParser('urlencoded', {
    extended: false,
    limit: '512kb',
    parameterLimit: 100,
  });

  // gzip, as the Compression chapter shows for Express-style adapters.
  // `compression` leaves ETag and every other header untouched, so a 304
  // still matches. `compressible` treats all `text/*` types as compressible,
  // which would buffer `text/event-stream` (SSE) chunks until the gzip buffer
  // fills or the response ends, so SSE is explicitly skipped here.
  app.use(
    compression({
      filter: (req, res) => {
        const type = String(res.getHeader('content-type') ?? '').toLowerCase();
        if (type.startsWith('text/event-stream')) return false;
        return compression.filter(req, res);
      },
    }),
  );

  setupVersioning(app);

  // Lazy OpenAPI catalog + in-process invoker for MCP and the in-app AI
  // assistant; zero boot cost when no agent inspects or invokes endpoints.
  try {
    app.get(ApiCatalogService, { strict: false }).attach(app);
    app.get(InternalApiInvoker, { strict: false }).attach(app);
  } catch {
    // Isolated apps booted without HttpConventionsModule omit agent gateway services.
  }
}

/**
 * /v1/notes: a breaking change ships as /v2 next to it (`@Version('2')` on
 * a route or `@Controller({ version: '2' })`). /health and the docs carry
 * no version (`VERSION_NEUTRAL`). Also what the OpenAPI dump applies.
 */
export function setupVersioning(app: INestApplication) {
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: DEFAULT_VERSION,
  });
}

/** A route's version when it declares none; the per-route body limits mount under it too. */
const DEFAULT_VERSION = '1';

/** The content types the JSON parsers read, global and per route alike. */
const JSON_TYPES = ['application/json', 'application/*+json'];

/** Before a JSON body is parsed: its depth, and its bytes kept (`rawBody`). */
const verifyJson = (req: object, _res: unknown, buffer: Buffer) => {
  refuseDeepJson(buffer);
  (req as { rawBody?: Buffer }).rawBody = buffer;
};

const joinPath = (...segments: string[]) => {
  const joined = segments
    .map((segment) => segment.replace(/^\/+|\/+$/g, ''))
    .filter((segment) => segment.length > 0)
    .join('/');
  return joined ? `/${joined}` : '/';
};

const asList = <T>(value: T | readonly T[] | undefined): readonly T[] =>
  value === undefined
    ? []
    : Array.isArray(value)
      ? (value as readonly T[])
      : [value as T];

/**
 * Mounts a route-scoped JSON parser for every handler (or controller) marked
 * with `@JsonBodyLimit()`, respecting URI versioning (`DEFAULT_VERSION`).
 */
function mountRouteJsonBodyLimits(app: NestNodeApplication) {
  const discovery = app.get(DiscoveryService, { strict: false });
  const scanner = app.get(MetadataScanner, { strict: false });
  const reflector = app.get(Reflector, { strict: false });
  const router = app.getHttpAdapter().getInstance();

  for (const wrapper of discovery.getControllers()) {
    const metatype = wrapper.metatype;
    const instance = wrapper.instance as object | undefined;
    if (!metatype || !instance) continue;

    const controllerPaths = asList<string>(
      Reflect.getMetadata(PATH_METADATA, metatype),
    );
    const controllerVersions = asList<string | typeof VERSION_NEUTRAL>(
      Reflect.getMetadata(VERSION_METADATA, metatype),
    );
    const prototype = Object.getPrototypeOf(instance) as Record<
      string,
      unknown
    >;

    for (const methodName of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[methodName];
      if (typeof handler !== 'function') continue;

      const limit = reflector.getAllAndOverride<number | string | undefined>(
        JSON_BODY_LIMIT_METADATA,
        [handler, metatype],
      );
      if (limit === undefined) continue;

      const methodCode = Reflect.getMetadata(METHOD_METADATA, handler) as
        RequestMethod | undefined;
      if (methodCode === undefined) continue;
      const httpMethod =
        methodCode === RequestMethod.ALL
          ? undefined
          : RequestMethod[methodCode];

      const methodPaths = asList<string>(
        Reflect.getMetadata(PATH_METADATA, handler),
      );
      const handlerVersions = asList<string | typeof VERSION_NEUTRAL>(
        Reflect.getMetadata(VERSION_METADATA, handler),
      );
      const versions =
        handlerVersions.length > 0
          ? handlerVersions
          : controllerVersions.length > 0
            ? controllerVersions
            : [DEFAULT_VERSION];

      const parser = jsonBodyParser({
        type: JSON_TYPES,
        limit,
        // A few KB of gzip would be megabytes to parse, before anyone is signed in.
        inflate: false,
        verify: verifyJson,
      });

      const basePaths = controllerPaths.length > 0 ? controllerPaths : [''];
      const leafPaths = methodPaths.length > 0 ? methodPaths : [''];
      for (const version of versions) {
        const prefix = version === VERSION_NEUTRAL ? '' : `v${version}`;
        for (const base of basePaths) {
          for (const leaf of leafPaths) {
            router.useExact(httpMethod, joinPath(prefix, base, leaf), parser);
          }
        }
      }
    }
  }
}
