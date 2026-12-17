import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { NestNodeApplication } from '@nestjs/platform-node';
import {
  ApiCatalogService,
  type ApiHttpMethod,
  normalizePath,
} from './api-catalog.service.js';

/** Header stamped on every in-process agent call to prevent nested recursion. */
export const INTERNAL_AGENT_DEPTH_HEADER = 'x-internal-agent-depth';

/** Maximum JSON/text response body returned to an LLM tool (32 KB). */
const MAX_RESPONSE_CHARS = 32_000;

/** Incoming HTTP request shape accepted by `extractCallerContext()`. */
export interface IncomingHttpRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

/**
 * Safe allowlisted caller context forwarded into `NodeAdapter.inject()`.
 * Never carries `Origin`, `Sec-Fetch-Site`, or arbitrary client headers.
 */
export interface CallerHttpContext {
  authorization?: string;
  cookie?: string;
  host?: string;
  acceptLanguage?: string;
  remoteAddress?: string;
  depth: number;
}

export interface InternalApiCallInput {
  method: ApiHttpMethod;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  ifMatch?: string;
  idempotencyKey?: string;
}

export interface InternalApiCallResult {
  status: number;
  ok: boolean;
  etag?: string;
  contentType?: string;
  data: unknown;
  truncated?: boolean;
}

function firstHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const raw = headers[name];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

/** Extracts ONLY the safe allowlisted caller context from a Node HTTP request. */
export function extractCallerContext(
  req: IncomingHttpRequestLike | undefined,
): CallerHttpContext {
  const headers = req?.headers;
  const depthRaw = firstHeader(headers, INTERNAL_AGENT_DEPTH_HEADER);
  const depth = depthRaw ? Math.max(0, Number.parseInt(depthRaw, 10) || 0) : 0;
  return {
    authorization: firstHeader(headers, 'authorization'),
    cookie: firstHeader(headers, 'cookie'),
    host: firstHeader(headers, 'host'),
    acceptLanguage: firstHeader(headers, 'accept-language'),
    remoteAddress: req?.ip ?? req?.socket?.remoteAddress,
    depth,
  };
}

function validateAndBuildUrl(
  rawPath: string,
  query?: Record<string, unknown>,
): { normalizedPath: string; url: string } {
  if (
    !rawPath ||
    !rawPath.startsWith('/') ||
    rawPath.startsWith('//') ||
    rawPath.includes('\\') ||
    rawPath.includes('..') ||
    /[\r\n\0]/.test(rawPath)
  ) {
    throw new BadRequestException({
      code: 'invalid_api_path',
      message: 'API path must be a clean relative path starting with /.',
    });
  }

  const [basePart, inlineQuery] = rawPath.split('?', 2);
  const normalizedPath = normalizePath(basePart!);
  const params = new URLSearchParams(inlineQuery ?? '');

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) {
            params.append(key, String(item));
          }
        }
      } else if (typeof value === 'object') {
        params.set(key, JSON.stringify(value));
      } else {
        params.set(key, String(value));
      }
    }
  }

  const qs = params.toString();
  return {
    normalizedPath,
    url: qs ? `${normalizedPath}?${qs}` : normalizedPath,
  };
}

/**
 * In-process API invoker built on `@nestjs/platform-node`'s `app.inject()`.
 *
 * Dispatches agent API calls through the FULL real NestJS HTTP pipeline
 * (middleware, `PrincipalGuard`, `Tenancy.enter()` / RLS, `@Can()`,
 * `ModeGuard`, throttling, Zod validation, ETags, idempotency, and audit) with
 * zero network hops and fail-closed catalog + recursion checks.
 */
@Injectable()
export class InternalApiInvoker {
  private app?: NestNodeApplication;

  constructor(private readonly catalog: ApiCatalogService) {}

  /** Called once by `setupHttp(app)` to bind the Nest application. */
  attach(app: NestNodeApplication) {
    this.app = app;
  }

  /**
   * Validates that `(method, path)` is cataloged and allowed for agents, then
   * dispatches it in-process as the caller.
   */
  async invoke(
    caller: CallerHttpContext,
    input: InternalApiCallInput,
  ): Promise<InternalApiCallResult> {
    if (!this.app) {
      throw new Error(
        'InternalApiInvoker is not attached to a Nest application. Ensure setupHttp(app) ran.',
      );
    }
    if (caller.depth >= 1) {
      throw new ForbiddenException({
        code: 'agent_recursion_refused',
        message: 'Nested internal agent API calls are not permitted.',
      });
    }

    const { normalizedPath, url } = validateAndBuildUrl(
      input.path,
      input.query,
    );
    const matched = this.catalog.match(input.method, normalizedPath);
    if (!matched) {
      throw new ForbiddenException({
        code: 'api_route_not_allowed',
        message: `Endpoint ${input.method} ${normalizedPath} is not available for agent invocation.`,
      });
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
      [INTERNAL_AGENT_DEPTH_HEADER]: String(caller.depth + 1),
    };
    if (caller.authorization) headers.authorization = caller.authorization;
    if (caller.cookie) headers.cookie = caller.cookie;
    if (caller.host) headers.host = caller.host;
    if (caller.acceptLanguage)
      headers['accept-language'] = caller.acceptLanguage;
    if (input.ifMatch) headers['if-match'] = input.ifMatch;
    if (input.idempotencyKey) headers['idempotency-key'] = input.idempotencyKey;

    const hasBody = input.body !== undefined && input.method !== 'GET';
    if (hasBody) {
      headers['content-type'] = 'application/json';
    }

    const response = await this.app.inject({
      method: input.method,
      url,
      headers,
      ...(caller.remoteAddress ? { remoteAddress: caller.remoteAddress } : {}),
      ...(hasBody
        ? {
            payload:
              typeof input.body === 'string'
                ? input.body
                : JSON.stringify(input.body),
          }
        : {}),
    });

    const contentType = String(response.headers['content-type'] ?? '');
    const etag =
      typeof response.headers.etag === 'string'
        ? response.headers.etag
        : undefined;
    const status = response.statusCode;
    const ok = status >= 200 && status < 300;

    if (status === 204 || response.body.length === 0) {
      return {
        status,
        ok,
        ...(etag ? { etag } : {}),
        ...(contentType ? { contentType } : {}),
        data: null,
      };
    }

    const lowerType = contentType.toLowerCase();
    const isJson =
      lowerType.includes('application/json') || lowerType.includes('+json');
    const isText =
      lowerType.startsWith('text/') &&
      !lowerType.startsWith('text/event-stream');

    if (!isJson && !isText) {
      return {
        status,
        ok,
        ...(etag ? { etag } : {}),
        contentType,
        data: {
          binary: true,
          bytes: response.rawPayload.length,
          message:
            'Non-JSON binary response omitted. Use a JSON endpoint or download directly in the app.',
        },
      };
    }

    if (response.body.length > MAX_RESPONSE_CHARS) {
      return {
        status,
        ok,
        ...(etag ? { etag } : {}),
        contentType,
        truncated: true,
        data: {
          truncated: true,
          totalBytes: response.body.length,
          preview: response.body.slice(0, MAX_RESPONSE_CHARS),
          hint: 'Response exceeded 32 KB. Narrow the request with limit, cursor, fields, or filters.',
        },
      };
    }

    if (isJson) {
      try {
        return {
          status,
          ok,
          ...(etag ? { etag } : {}),
          contentType,
          data: JSON.parse(response.body) as unknown,
        };
      } catch {
        return {
          status,
          ok,
          ...(etag ? { etag } : {}),
          contentType,
          data: response.body,
        };
      }
    }

    return {
      status,
      ok,
      ...(etag ? { etag } : {}),
      contentType,
      data: response.body,
    };
  }
}
