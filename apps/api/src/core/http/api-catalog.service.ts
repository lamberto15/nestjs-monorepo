import {
  type INestApplication,
  Injectable,
  RequestMethod,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import {
  METHOD_METADATA,
  PATH_METADATA,
  VERSION_METADATA,
} from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { OpenAPIObject } from '@nestjs/swagger';
import { AGENT_EXCLUDE_METADATA } from './agent-exclude.decorator.js';
import { buildOpenApiDocument } from './openapi.js';

export const API_HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
] as const;
export type ApiHttpMethod = (typeof API_HTTP_METHODS)[number];

export interface ApiOperationSummary {
  method: ApiHttpMethod;
  path: string;
  tags: string[];
  summary: string;
  readOnly: boolean;
}

export interface ApiOperationDetail extends ApiOperationSummary {
  description?: string;
  parameters: {
    name: string;
    in: 'path' | 'query' | 'header';
    required: boolean;
    description?: string;
    schema?: Record<string, unknown>;
  }[];
  requestBody?: {
    required: boolean;
    schema: Record<string, unknown>;
  };
  supportsIfMatch: boolean;
  supportsIdempotencyKey: boolean;
}

interface CompiledOperation {
  summary: ApiOperationSummary;
  detail: ApiOperationDetail;
  searchText: string;
}

/**
 * Routes under `/v1/auth/*` that are strictly read-only identity inspection
 * and safe for agents to call. Every other `/v1/auth/*` endpoint (sign-in,
 * sign-up, tokens, MFA, passkeys, SSO callbacks, tenant switch, sessions
 * revocation, impersonation) is denied by default.
 */
const ALLOWED_AUTH_READS = new Set([
  'GET /v1/auth/me',
  'GET /v1/auth/tenants',
  'GET /v1/auth/sessions',
  'GET /v1/auth/methods',
]);

/**
 * Hardcoded fail-closed denylist of routes that agents must NEVER discover or
 * invoke: prevents recursion (`/v1/ai/*`, `/v1/mcp`), self-approval
 * (`/v1/ai/actions/*`), session/auth tampering (`/v1/auth/*`), break-glass
 * elevation, destructive account erasure, and non-API infrastructure routes.
 * Any other route an agent must not call says so itself: `@AgentExclude()`.
 */
export function isDeniedAgentRoute(
  method: string,
  templatePath: string,
): boolean {
  const upper = method.toUpperCase();
  const normalized = normalizePath(templatePath);

  if (normalized === '/v1/mcp' || normalized.startsWith('/v1/mcp/')) {
    return true;
  }
  if (normalized === '/v1/ai' || normalized.startsWith('/v1/ai/')) {
    return true;
  }
  if (normalized === '/v1/auth' || normalized.startsWith('/v1/auth/')) {
    return !ALLOWED_AUTH_READS.has(`${upper} ${normalized}`);
  }
  if (
    normalized === '/v1/account/deletion' ||
    normalized.startsWith('/v1/account/deletion/') ||
    normalized === '/v1/account/avatar'
  ) {
    return true;
  }
  if (/(?:^|\/)break-glass(?:\/|$)/.test(normalized)) {
    return true;
  }
  if (
    normalized === '/health' ||
    normalized.startsWith('/health/') ||
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    normalized === '/api-json' ||
    normalized === '/api-yaml' ||
    normalized.startsWith('/.well-known/')
  ) {
    return true;
  }
  return false;
}

/**
 * Normalizes a route path: strips query strings, collapses duplicate slashes,
 * removes trailing slash (except root `/`).
 */
export function normalizePath(raw: string): string {
  const withoutQuery = raw.split('?')[0] ?? '';
  const collapsed = withoutQuery.replace(/\/+/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed || '/';
}

const PARAMETER = /\{[^}]+\}/g;

function templateToRegex(template: string): RegExp {
  const literals = template
    .split(PARAMETER)
    .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${literals.join('[^/]+')}$`);
}

/** Sorts templates as the router tries them: a literal before a parameter. */
function byRouterOrder(a: string, b: string): number {
  return a.replace(PARAMETER, '\0') > b.replace(PARAMETER, '\0') ? -1 : 1;
}

function asList<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

/** As the document writes it: an optional part (`{/:id}`) with its text, a wildcard (`*path`) as a parameter. */
function joinOpenApiPath(...segments: string[]): string {
  const joined = segments
    .map((s) => s.replace(/^\/+|\/+$/g, ''))
    .filter((s) => s.length > 0)
    .join('/')
    .replace(/[{}]/g, '')
    .replace(/[:*]([A-Za-z0-9_]+)/g, '{$1}');
  return joined ? `/${joined}` : '/';
}

/**
 * Resolves local `#/components/schemas/...` `$ref` pointers up to `depth = 6`
 * so the LLM receives a self-contained, compact JSON Schema for one endpoint.
 */
function resolveSchema(
  node: unknown,
  components: Record<string, unknown>,
  seen = new Set<string>(),
  depth = 0,
): unknown {
  if (depth > 6 || node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    return node.map((item) => resolveSchema(item, components, seen, depth + 1));
  }
  if (typeof node !== 'object') return node;

  const obj = node as Record<string, unknown>;
  if (
    typeof obj.$ref === 'string' &&
    obj.$ref.startsWith('#/components/schemas/')
  ) {
    const name = obj.$ref.slice('#/components/schemas/'.length);
    if (seen.has(name) || !(name in components)) {
      return {
        type: 'object',
        description: `Recursive or external ref: ${name}`,
      };
    }
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    const resolved = resolveSchema(
      components[name],
      components,
      nextSeen,
      depth + 1,
    );
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
      const { $ref: _, ...siblings } = obj;
      return { ...(resolved as Record<string, unknown>), ...siblings };
    }
    return resolved;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = resolveSchema(v, components, seen, depth + 1);
  }
  return out;
}

/**
 * Lazy in-memory OpenAPI 3.1 catalog of the API's agent-accessible routes.
 *
 * Attached inside `setupHttp(app)` and compiled once on first use, so boot and
 * tests that never touch MCP or AI pay zero cost. Works even when `OPENAPI=off`
 * hides public Swagger UI in production.
 */
@Injectable()
export class ApiCatalogService {
  private app?: INestApplication;
  private compiled?: CompiledOperation[];
  /** Every `METHOD /path`, in the router's order; null: closed to agents. */
  private routes?: [RegExp, CompiledOperation | null][];

  /** Called once by `setupHttp(app)` to bind the Nest application. */
  attach(app: INestApplication) {
    this.app = app;
    this.compiled = undefined;
    this.routes = undefined;
  }

  /**
   * Indexes a pre-built OpenAPI document directly (primarily for unit tests
   * that don't boot a full Nest application).
   */
  loadDocument(
    document: OpenAPIObject,
    excluded: ReadonlySet<string> = new Set(),
  ) {
    this.compile(document, excluded);
  }

  /**
   * Searches agent-accessible API operations by keyword, tag, and/or HTTP
   * method. Returns compact summaries designed for low LLM token usage.
   */
  search(options: {
    query?: string;
    tag?: string;
    method?: ApiHttpMethod;
    limit?: number;
  }): { total: number; items: ApiOperationSummary[] } {
    const ops = this.ensureCompiled();
    const limit = Math.max(1, Math.min(options.limit ?? 20, 40));
    const tagLower = options.tag?.trim().toLowerCase();
    const methodUpper = options.method?.toUpperCase() as
      ApiHttpMethod | undefined;
    const tokens = (options.query ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    const scored: { op: CompiledOperation; score: number }[] = [];
    for (const op of ops) {
      if (methodUpper && op.summary.method !== methodUpper) continue;
      if (
        tagLower &&
        !op.summary.tags.some((t) => t.toLowerCase() === tagLower)
      ) {
        continue;
      }
      if (tokens.length === 0) {
        scored.push({ op, score: 1 });
        continue;
      }
      let score = 0;
      let matchedAll = true;
      for (const token of tokens) {
        if (!op.searchText.includes(token)) {
          matchedAll = false;
          break;
        }
        if (op.summary.path.toLowerCase().includes(token)) score += 3;
        if (op.summary.tags.some((t) => t.toLowerCase().includes(token))) {
          score += 2;
        }
        if (op.summary.summary.toLowerCase().includes(token)) score += 2;
        score += 1;
      }
      if (matchedAll) {
        scored.push({ op, score });
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.op.summary.path.localeCompare(b.op.summary.path) ||
        a.op.summary.method.localeCompare(b.op.summary.method),
    );

    return {
      total: scored.length,
      items: scored.slice(0, limit).map((s) => s.op.summary),
    };
  }

  /**
   * Returns full parameter and JSON request-body schemas for one cataloged
   * endpoint. Accepts either the OpenAPI template path (`/v1/access/roles/{id}`)
   * or a concrete path (`/v1/access/roles/123`).
   */
  describe(method: ApiHttpMethod, path: string): ApiOperationDetail | null {
    const exact = this.match(method, path);
    return exact?.detail ?? null;
  }

  /**
   * The operation the router would run for an HTTP method and concrete (or
   * template) path. Returns `null` if unknown, denylisted, or
   * `@AgentExclude()`d.
   */
  match(method: string, path: string): CompiledOperation | null {
    const upper = method.toUpperCase() as ApiHttpMethod;
    if (!(API_HTTP_METHODS as readonly string[]).includes(upper)) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURI(normalizePath(path)); // The router compares it decoded.
    } catch {
      return null;
    }
    if (isDeniedAgentRoute(upper, decoded)) {
      return null;
    }
    this.ensureCompiled();
    const route = this.routes!.find(([pattern]) =>
      pattern.test(`${upper} ${decoded}`),
    );
    return route?.[1] ?? null;
  }

  /** Lists all unique OpenAPI tags present in the allowed catalog. */
  tags(): string[] {
    const set = new Set<string>();
    for (const op of this.ensureCompiled()) {
      for (const tag of op.summary.tags) set.add(tag);
    }
    return [...set].sort();
  }

  private ensureCompiled(): CompiledOperation[] {
    if (this.compiled) return this.compiled;
    if (!this.app) {
      throw new Error(
        'ApiCatalogService is not attached to a Nest application. Ensure setupHttp(app) ran.',
      );
    }
    const document = buildOpenApiDocument(this.app);
    const excluded = this.collectExcludedRoutes(this.app, document);
    this.compile(document, excluded);
    return this.compiled!;
  }

  /** The routes agents may not call: `@AgentExclude()`, and any the document leaves out. */
  private collectExcludedRoutes(
    app: INestApplication,
    document: OpenAPIObject,
  ): Set<string> {
    const excluded = new Set<string>();
    const documented = new Set(
      Object.entries(document.paths).flatMap(([path, item]) =>
        Object.keys(item).map(
          (method) => `${method.toUpperCase()} ${normalizePath(path)}`,
        ),
      ),
    );
    const discovery = app.get(DiscoveryService, { strict: false });
    const scanner = app.get(MetadataScanner, { strict: false });
    const reflector = app.get(Reflector, { strict: false });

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

        const isExcluded = reflector.getAllAndOverride<boolean>(
          AGENT_EXCLUDE_METADATA,
          [handler, metatype],
        );
        const methodCode = Reflect.getMetadata(METHOD_METADATA, handler) as
          RequestMethod | undefined;
        if (methodCode === undefined) continue;
        const methods =
          methodCode === RequestMethod.ALL
            ? API_HTTP_METHODS
            : ([RequestMethod[methodCode]] as readonly string[]);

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
              : ['1'];

        const basePaths = controllerPaths.length > 0 ? controllerPaths : [''];
        const leafPaths = methodPaths.length > 0 ? methodPaths : [''];

        for (const version of versions) {
          const prefix = version === VERSION_NEUTRAL ? '' : `v${version}`;
          for (const base of basePaths) {
            for (const leaf of leafPaths) {
              const path = normalizePath(joinOpenApiPath(prefix, base, leaf));
              for (const m of methods) {
                const key = `${m.toUpperCase()} ${path}`;
                if (isExcluded || !documented.has(key)) excluded.add(key);
              }
            }
          }
        }
      }
    }
    return excluded;
  }

  private compile(document: OpenAPIObject, excluded: ReadonlySet<string>) {
    const components = (document.components?.schemas ?? {}) as Record<
      string,
      unknown
    >;
    const compiled: CompiledOperation[] = [];
    const routes = new Map<string, CompiledOperation | null>(
      [...excluded].map((key) => [key, null]),
    );

    for (const [rawPath, pathItem] of Object.entries(document.paths ?? {})) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      const path = normalizePath(rawPath);

      for (const method of API_HTTP_METHODS) {
        const op = (pathItem as Record<string, unknown>)[
          method.toLowerCase()
        ] as Record<string, unknown> | undefined;
        if (!op || typeof op !== 'object') continue;

        const key = `${method} ${path}`;
        routes.set(key, null); // Closed, unless the checks below let it through.
        if (excluded.has(key) || isDeniedAgentRoute(method, path)) continue;

        // Skip endpoints whose request body only accepts binary/multipart uploads.
        const rawBody = op.requestBody as
          | {
              required?: boolean;
              content?: Record<string, { schema?: unknown }>;
            }
          | undefined;
        let requestBody: ApiOperationDetail['requestBody'];
        if (rawBody?.content) {
          const contentTypes = Object.keys(rawBody.content);
          const jsonEntry =
            rawBody.content['application/json'] ??
            Object.entries(rawBody.content).find(([ct]) =>
              ct.endsWith('+json'),
            )?.[1];
          if (contentTypes.length > 0 && !jsonEntry) {
            continue;
          }
          if (jsonEntry?.schema) {
            requestBody = {
              required: rawBody.required === true,
              schema: resolveSchema(jsonEntry.schema, components) as Record<
                string,
                unknown
              >,
            };
          }
        }

        // Skip endpoints that exclusively stream SSE or download binary attachments.
        const rawResponses = (op.responses ?? {}) as Record<
          string,
          { content?: Record<string, unknown> }
        >;
        const okResponse =
          rawResponses['200'] ?? rawResponses['201'] ?? rawResponses['202'];
        if (okResponse?.content) {
          const responseTypes = Object.keys(okResponse.content);
          const hasJsonOrText = responseTypes.some(
            (ct) =>
              ct.includes('json') ||
              (ct.startsWith('text/') && !ct.startsWith('text/event-stream')),
          );
          if (responseTypes.length > 0 && !hasJsonOrText) {
            continue;
          }
        }

        const rawParams = [
          ...((pathItem as { parameters?: unknown[] }).parameters ?? []),
          ...((op.parameters as unknown[] | undefined) ?? []),
        ] as {
          name?: string;
          in?: string;
          required?: boolean;
          description?: string;
          schema?: unknown;
        }[];

        let supportsIfMatch = false;
        let supportsIdempotencyKey = false;
        const parameters: ApiOperationDetail['parameters'] = [];

        for (const p of rawParams) {
          if (!p?.name || !p.in) continue;
          const lowerName = p.name.toLowerCase();
          if (p.in === 'header') {
            if (lowerName === 'if-match') supportsIfMatch = true;
            if (lowerName === 'idempotency-key') supportsIdempotencyKey = true;
            continue;
          }
          if (p.in !== 'path' && p.in !== 'query') continue;
          parameters.push({
            name: p.name,
            in: p.in,
            required: p.in === 'path' || p.required === true,
            ...(p.description ? { description: p.description } : {}),
            ...(p.schema
              ? {
                  schema: resolveSchema(p.schema, components) as Record<
                    string,
                    unknown
                  >,
                }
              : {}),
          });
        }

        const tags = Array.isArray(op.tags)
          ? op.tags.filter((t): t is string => typeof t === 'string')
          : [];
        const summaryText =
          typeof op.summary === 'string' && op.summary.trim()
            ? op.summary.trim()
            : `${method} ${path}`;
        const descriptionText =
          typeof op.description === 'string' && op.description.trim()
            ? op.description.trim()
            : undefined;
        const readOnly = method === 'GET';

        const summary: ApiOperationSummary = {
          method,
          path,
          tags,
          summary: summaryText,
          readOnly,
        };
        const detail: ApiOperationDetail = {
          ...summary,
          ...(descriptionText ? { description: descriptionText } : {}),
          parameters,
          ...(requestBody ? { requestBody } : {}),
          supportsIfMatch,
          supportsIdempotencyKey,
        };

        const searchText = [
          method,
          path,
          ...tags,
          summaryText,
          descriptionText ?? '',
        ]
          .join(' ')
          .toLowerCase();

        const entry: CompiledOperation = {
          summary,
          detail,
          searchText,
        };
        compiled.push(entry);
        routes.set(key, entry);
      }
    }

    this.compiled = compiled;
    this.routes = [...routes]
      .sort(([a], [b]) => byRouterOrder(a, b))
      .map(([key, operation]) => [templateToRegex(key), operation]);
  }
}
