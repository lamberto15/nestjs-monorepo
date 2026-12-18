import type { OpenAPIObject } from '@nestjs/swagger';
import {
  ApiCatalogService,
  isDeniedAgentRoute,
} from './api-catalog.service.js';

function sampleDocument(): OpenAPIObject {
  return {
    openapi: '3.0.0',
    info: { title: 'Test API', version: '1.0' },
    components: {
      schemas: {
        CreateRoleBody: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string' },
            parent: { $ref: '#/components/schemas/RoleNode' },
          },
        },
        RoleNode: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            parent: { $ref: '#/components/schemas/RoleNode' },
          },
        },
      },
    },
    paths: {
      '/v1/access/roles': {
        get: {
          tags: ['access'],
          summary: 'List tenant roles',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
        post: {
          tags: ['access'],
          summary: 'Create a tenant role',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateRoleBody' },
              },
            },
          },
          responses: {
            '201': {
              description: 'created',
              content: { 'application/json': {} },
            },
          },
        },
      },
      '/v1/access/roles/{id}': {
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'If-Match',
            in: 'header',
            required: false,
            schema: { type: 'string' },
          },
        ],
        patch: {
          tags: ['access'],
          summary: 'Update a role',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
      '/v1/files/upload': {
        post: {
          tags: ['files'],
          summary: 'Multipart upload only',
          requestBody: {
            required: true,
            content: { 'multipart/form-data': { schema: { type: 'object' } } },
          },
          responses: { '201': { description: 'created' } },
        },
      },
      '/v1/files/{id}/download': {
        get: {
          tags: ['files'],
          summary: 'Binary download only',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/octet-stream': {} },
            },
          },
        },
      },
      '/v1/events/stream': {
        get: {
          tags: ['events'],
          summary: 'SSE stream only',
          responses: {
            '200': { description: 'ok', content: { 'text/event-stream': {} } },
          },
        },
      },
      '/v1/auth/sign-in': {
        post: {
          tags: ['auth'],
          summary: 'Sign in',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
      '/v1/auth/me': {
        get: {
          tags: ['auth'],
          summary: 'Current principal',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
        patch: {
          tags: ['auth'],
          summary: 'Update current profile',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
      '/v1/ai/actions/{id}/approve': {
        post: {
          tags: ['ai'],
          summary: 'Approve action',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
      '/v1/mcp': {
        post: {
          tags: ['mcp'],
          summary: 'MCP endpoint',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
      '/v1/tenants/{id}/break-glass': {
        post: {
          tags: ['tenants'],
          summary: 'Request break glass',
          responses: {
            '201': {
              description: 'created',
              content: { 'application/json': {} },
            },
          },
        },
      },
      '/v1/secret-internal': {
        get: {
          tags: ['internal'],
          summary: 'Excluded via decorator',
          responses: {
            '200': { description: 'ok', content: { 'application/json': {} } },
          },
        },
      },
    },
  };
}

describe('ApiCatalogService', () => {
  it('enforces the hardcoded fail-closed denylist', () => {
    expect(isDeniedAgentRoute('POST', '/v1/auth/sign-in')).toBe(true);
    expect(isDeniedAgentRoute('PATCH', '/v1/auth/me')).toBe(true);
    expect(isDeniedAgentRoute('GET', '/v1/auth/me')).toBe(false);
    expect(isDeniedAgentRoute('GET', '/v1/auth/tenants')).toBe(false);
    expect(isDeniedAgentRoute('POST', '/v1/ai/chat')).toBe(true);
    expect(isDeniedAgentRoute('POST', '/v1/ai/actions/123/approve')).toBe(true);
    expect(isDeniedAgentRoute('POST', '/v1/mcp')).toBe(true);
    expect(isDeniedAgentRoute('POST', '/v1/tenants/t1/break-glass')).toBe(true);
    expect(isDeniedAgentRoute('DELETE', '/v1/account/deletion')).toBe(true);
    expect(isDeniedAgentRoute('GET', '/health/ready')).toBe(true);
    expect(isDeniedAgentRoute('GET', '/v1/access/roles')).toBe(false);
  });

  it('filters out denylisted, @AgentExclude(), multipart-only, binary, and SSE routes', () => {
    const catalog = new ApiCatalogService();
    catalog.loadDocument(
      sampleDocument(),
      new Set(['GET /v1/secret-internal']),
    );

    const all = catalog.search({ limit: 40 });
    const keys = all.items.map((i) => `${i.method} ${i.path}`);
    expect(keys).toEqual([
      'GET /v1/access/roles',
      'POST /v1/access/roles',
      'PATCH /v1/access/roles/{id}',
      'GET /v1/auth/me',
    ]);
  });

  it('searches by keyword, tag, and HTTP method and resolves concrete paths', () => {
    const catalog = new ApiCatalogService();
    catalog.loadDocument(sampleDocument());

    const writes = catalog.search({ query: 'role', method: 'POST' });
    expect(writes.items.map((i) => `${i.method} ${i.path}`)).toEqual([
      'POST /v1/access/roles',
    ]);

    const matched = catalog.match(
      'PATCH',
      '/v1/access/roles/01950000-0000-7000-8000-000000000001',
    );
    expect(matched?.summary.path).toBe('/v1/access/roles/{id}');
    expect(matched?.detail.supportsIfMatch).toBe(true);

    expect(catalog.match('POST', '/v1/auth/sign-in')).toBeNull();
    expect(catalog.match('POST', '/v1/ai/actions/1/approve')).toBeNull();
  });

  it('resolves local $ref schemas cleanly without infinite recursion on cycles', () => {
    const catalog = new ApiCatalogService();
    catalog.loadDocument(sampleDocument());

    const detail = catalog.describe('POST', '/v1/access/roles');
    expect(detail?.requestBody?.required).toBe(true);
    const props = (
      detail?.requestBody?.schema as { properties?: Record<string, unknown> }
    )?.properties;
    expect(props?.name).toEqual({ type: 'string' });
    expect(props?.parent).toBeDefined();
  });
});
