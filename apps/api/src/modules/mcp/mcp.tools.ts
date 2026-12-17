import {
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { t } from '@nestjs/i18n';
import { type McpContext, Tool } from '@nestjs/mcp';
import { z } from 'zod';
import {
  API_HTTP_METHODS,
  ApiCatalogService,
} from '../../core/http/api-catalog.service.js';
import {
  extractCallerContext,
  type IncomingHttpRequestLike,
  InternalApiInvoker,
} from '../../core/http/internal-api-invoker.service.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { RequestPrincipal } from '../../iam/auth/principal.js';
import { ListsService } from '../lists/lists.service.js';
import { SearchService } from '../search/search.service.js';
import { McpTools } from './mcp-tools.js';

const describeListInput = z.object({
  subject: z
    .string()
    .min(1)
    .max(100)
    .describe('The kind of record, as permissions name it: TestItem, User.'),
});

/** GET /v1/search's query, as arguments. */
const searchInput = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Words match anywhere; "quoted words" as a phrase; -word excludes; or between words.',
    ),
  subject: z
    .string()
    .max(100)
    .optional()
    .describe('Only this kind of record (TestItem); default: every kind.'),
  limit: z.number().int().min(1).max(50).default(20),
});

const searchApiInput = z.object({
  query: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe('Keywords matching path, tag, summary, or description.'),
  tag: z
    .string()
    .trim()
    .max(64)
    .optional()
    .describe('Optional OpenAPI tag filter (e.g. access, settings, webhooks).'),
  method: z
    .enum(API_HTTP_METHODS)
    .optional()
    .describe('Optional HTTP method filter.'),
  limit: z.number().int().min(1).max(40).default(20),
});

const describeApiInput = z.object({
  method: z.enum(API_HTTP_METHODS).describe('HTTP method of the endpoint.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Endpoint path from search_api, e.g. /v1/access/roles/{id}.'),
});

const callApiInput = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe(
      'Concrete GET endpoint path starting with /, e.g. /v1/access/roles.',
    ),
  query: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional query parameters object.'),
});

const WRITE_HTTP_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

const mutateApiInput = z.object({
  method: z.enum(WRITE_HTTP_METHODS).describe('HTTP write method.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe('Concrete endpoint path starting with /, e.g. /v1/access/roles.'),
  query: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional query parameters object.'),
  body: z
    .unknown()
    .optional()
    .describe('JSON request body matching describe_api requestBody.schema.'),
  ifMatch: z
    .string()
    .max(256)
    .optional()
    .describe('Optional ETag for conditional PATCH/DELETE (If-Match header).'),
  idempotencyKey: z
    .string()
    .max(256)
    .optional()
    .describe('Optional Idempotency-Key header for POST creation.'),
});

function toMcpHttpError(status: number, data: unknown): HttpException {
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>;
    return new HttpException(
      {
        ...(typeof obj.code === 'string' && { code: obj.code }),
        message:
          typeof obj.detail === 'string'
            ? obj.detail
            : typeof obj.message === 'string'
              ? obj.message
              : typeof obj.title === 'string'
                ? obj.title
                : 'Request failed.',
        ...(Array.isArray(obj.errors) && { errors: obj.errors }),
        ...(Array.isArray(obj.fields) && { fields: obj.fields }),
      },
      status,
    );
  }
  return new HttpException(
    typeof data === 'string' && data ? data : 'Request failed.',
    status,
  );
}

/**
 * Tools of the app as a whole, each one call of the module that owns it:
 * who the caller is, how a list may be queried, the global search. A record's own tools
 * come with `McpModule.forRecord()`.
 */
@McpTools()
@Injectable()
export class McpAppTools {
  constructor(
    private readonly access: AccessService,
    private readonly tenancy: Tenancy,
    private readonly lists: ListsService,
    private readonly searches: SearchService,
    private readonly apiCatalog: ApiCatalogService,
    private readonly invoker: InternalApiInvoker,
  ) {}

  @Tool({
    name: 'whoami',
    title: 'Who am I',
    description:
      'Who you act as (a user or an API client), the active tenant (id, name, slug) you act in, and your permissions: each subject and action you hold, with its conditions (mine: only your own records). Call it first to learn what you may do.',
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // The caller's own principal.
  async whoami(
    _input: unknown,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    const [tenant, permissions] = await Promise.all([
      user.tenantId ? this.tenancy.find(user.tenantId) : undefined,
      this.access.permissions(user),
    ]);
    return {
      principal:
        user.kind === 'user'
          ? { kind: user.kind, id: user.id, email: user.email, name: user.name }
          : { kind: user.kind, id: user.id, name: user.name },
      tenantId: user.tenantId,
      tenant: tenant
        ? { id: tenant.id, name: tenant.name, slug: tenant.slug }
        : null,
      permissions,
    };
  }

  @Tool({
    name: 'describe_list',
    title: 'Describe a list',
    description:
      "How a kind of record's list may be queried: its fields, the filters and operators each takes, the sorts, whether it searches (q), and the views. The <path>_list tool takes these as its arguments. Fields your permissions hide are left out.",
    inputSchema: describeListInput,
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // Checked below, on the subject (as GET /v1/lists/{subject}).
  async describeList(
    { subject }: z.infer<typeof describeListInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    // An unknown subject is a 404 before any permission is asked.
    this.lists.source(subject);
    if (!(await this.lists.mayRead(user, subject))) {
      throw new ForbiddenException(t('mcp.listForbidden'));
    }
    return this.lists.describe(user, subject);
  }

  @Tool({
    name: 'search',
    title: 'Search',
    description:
      'Searches every kind of record you may read, as GET /v1/search: best matches first, across kinds, each hit its subject and id (the <path>_get tool reads it), a title and a snippet with the matches in <b>…</b>.',
    inputSchema: searchInput,
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // Each record filters by what the caller may read.
  async search(
    { q, subject, limit }: z.infer<typeof searchInput>,
    _context: unknown,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return { items: await this.searches.search(user, q, { subject, limit }) };
  }

  @Tool({
    name: 'search_api',
    title: 'Search API endpoints',
    description:
      'Searches all OpenAPI endpoints available in this application by keyword, tag, or HTTP method. Use this with describe_api + call_api/mutate_api to reach any workspace feature beyond record tools.',
    inputSchema: searchApiInput,
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // Discovery returns public route metadata only; execution checks @Can() and RLS.
  searchApi(input: z.infer<typeof searchApiInput>) {
    const result = this.apiCatalog.search(input);
    return {
      ...result,
      ...(result.items.length === 0 && {
        availableTags: this.apiCatalog.tags(),
      }),
    };
  }

  @Tool({
    name: 'describe_api',
    title: 'Describe an API endpoint',
    description:
      'Returns parameters, query schema, JSON requestBody schema, and header requirements (If-Match, Idempotency-Key) for one endpoint returned by search_api.',
    inputSchema: describeApiInput,
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // Route metadata only; caller permissions are checked when invoked.
  describeApi({ method, path }: z.infer<typeof describeApiInput>) {
    const detail = this.apiCatalog.describe(method, path);
    if (!detail) {
      throw new NotFoundException(
        `Endpoint ${method} ${path} is not in the agent API catalog.`,
      );
    }
    return detail;
  }

  @Tool({
    name: 'call_api',
    title: 'Call a read-only GET API endpoint',
    description:
      'Executes any GET endpoint found with search_api as the current principal through the full API guard, RLS, and permission pipeline.',
    inputSchema: callApiInput,
    annotations: { readOnlyHint: true },
  })
  @Can.Anyone() // Invoker dispatches through PrincipalGuard, @Can(), Tenancy/RLS, and validation.
  async callApi(
    { path, query }: z.infer<typeof callApiInput>,
    context: McpContext<IncomingHttpRequestLike>,
  ) {
    const res = await this.invoker.invoke(
      extractCallerContext(context?.request),
      {
        method: 'GET',
        path,
        query,
      },
    );
    if (!res.ok) {
      throw toMcpHttpError(res.status, res.data);
    }
    return {
      status: res.status,
      ...(res.etag && { etag: res.etag }),
      ...(res.truncated && { truncated: true }),
      data: res.data,
    };
  }

  @Tool({
    name: 'mutate_api',
    title: 'Call a write API endpoint',
    description:
      'Executes a POST, PUT, PATCH, or DELETE endpoint found with search_api and inspectable via describe_api, enforced by the current principal permissions, ETag, idempotency, and read-only mode.',
    inputSchema: mutateApiInput,
    annotations: { readOnlyHint: false },
  })
  @Can.Anyone() // Invoker enforces @Can(), ModeGuard (readOnlyHint: false), and validation on the target route.
  async mutateApi(
    {
      method,
      path,
      query,
      body,
      ifMatch,
      idempotencyKey,
    }: z.infer<typeof mutateApiInput>,
    context: McpContext<IncomingHttpRequestLike>,
  ) {
    const res = await this.invoker.invoke(
      extractCallerContext(context?.request),
      {
        method,
        path,
        query,
        body,
        ifMatch,
        idempotencyKey,
      },
    );
    if (!res.ok) {
      throw toMcpHttpError(res.status, res.data);
    }
    return {
      status: res.status,
      ...(res.etag && { etag: res.etag }),
      ...(res.truncated && { truncated: true }),
      data: res.data,
    };
  }
}
