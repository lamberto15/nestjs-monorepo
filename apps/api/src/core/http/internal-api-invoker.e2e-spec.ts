import { Body, Controller, Get, Module, Param, Post } from '@nestjs/common';
import { Can } from '@nestjs/authorization';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import { AccessPolicy } from '../../iam/access/access.policy.js';
import { MetricsModule } from '../metrics/metrics.module.js';
import { AgentExclude } from './agent-exclude.decorator.js';
import { ApiCatalogService } from './api-catalog.service.js';
import { Etag } from './etag.js';
import {
  extractCallerContext,
  InternalApiInvoker,
} from './internal-api-invoker.service.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.REDIS_PREFIX = `test-invoker-${process.pid}-${Date.now()}:`;
});

const echoBodySchema = z.object({ message: z.string().min(1).max(100) });

@ApiTags('probe')
@Controller('gateway-probe')
class GatewayProbeController {
  @Get('public')
  @Can.Anyone()
  @Etag()
  @ApiOperation({ summary: 'Probe public route' })
  getPublic() {
    return { ok: true };
  }

  @Get('admin-only/:item')
  @Can(AccessPolicy, 'open')
  @ApiOperation({ summary: 'Probe admin route' })
  getAdminOnly(@Param('item') item: string) {
    return { item };
  }

  @Post('echo')
  @Can(AccessPolicy, 'open')
  @ApiOperation({ summary: 'Probe post route' })
  postEcho(
    @Body({ schema: echoBodySchema }) body: z.infer<typeof echoBodySchema>,
  ) {
    return { echoed: body.message };
  }

  @Get(['hidden', ':item.csv', ':item/:other'])
  @Can.Anyone()
  @AgentExclude()
  @ApiOperation({ summary: 'Excluded route' })
  getHidden() {
    return { secret: true };
  }

  @Get(['optional{/:part}', 'wildcard/*path'])
  @Can.Anyone()
  @AgentExclude()
  @ApiOperation({ summary: 'Excluded, with an optional part or a wildcard' })
  getHiddenParts() {
    return { secret: true };
  }

  // The routes below share paths with the excluded ones: the router decides.
  @Get('undocumented')
  @ApiExcludeEndpoint()
  @Can.Anyone()
  undocumented() {
    return { hidden: true };
  }

  @Get(':item')
  @Can.Anyone()
  @ApiOperation({ summary: 'Probe route beside the excluded one' })
  getItem(@Param('item') item: string) {
    return { item };
  }

  @Get(':item/a/b')
  @Can.Anyone()
  @ApiOperation({ summary: 'Probe route beside the excluded wildcard' })
  getItemPart(@Param('item') item: string) {
    return { item };
  }

  @Get('hidden/:item')
  @Can.Anyone()
  @ApiOperation({ summary: 'Probe route under the excluded one' })
  getUnderHidden(@Param('item') item: string) {
    return { under: item };
  }
}

@Module({ controllers: [GatewayProbeController] })
class GatewayProbeModule {}

describe('InternalApiInvoker & ApiCatalogService (e2e)', () => {
  let app: NestNodeApplication;
  let invoker: InternalApiInvoker;
  let catalog: ApiCatalogService;
  let adminHeaders: { authorization: string };
  let readerHeaders: { authorization: string };

  beforeAll(async () => {
    app = await bootModules(
      ...accessModules(),
      MetricsModule,
      GatewayProbeModule,
    );
    invoker = app.get(InternalApiInvoker);
    catalog = app.get(ApiCatalogService);

    const { tenantId, admin } = await tenantWithAdmin(app);
    adminHeaders = admin.headers;
    const plain = await member(app, tenantId, []);
    readerHeaders = plain.headers;
  });

  afterAll(async () => {
    await app?.close();
  });

  it('indexes allowed routes lazily and omits @AgentExclude() and denylisted routes', () => {
    const probes = catalog.search({ tag: 'probe', limit: 20 });
    expect(probes.items.map((i) => `${i.method} ${i.path}`)).toEqual([
      'GET /v1/gateway-probe/{item}',
      'GET /v1/gateway-probe/{item}/a/b',
      'GET /v1/gateway-probe/admin-only/{item}',
      'POST /v1/gateway-probe/echo',
      'GET /v1/gateway-probe/hidden/{item}',
      'GET /v1/gateway-probe/public',
    ]);

    expect(catalog.match('GET', '/v1/gateway-probe/hidden')).toBeNull();
    // Not the open `:item` route the document alone would show.
    expect(catalog.match('GET', '/v1/gateway-probe/undocumented')).toBeNull();
    expect(catalog.match('POST', '/v1/auth/sign-in')).toBeNull();
  });

  it('enforces @Can(), ETag headers, Zod validation, recursion guard, and path checks', async () => {
    const adminCaller = extractCallerContext({
      headers: adminHeaders,
      ip: '127.0.0.1',
    });
    const readerCaller = extractCallerContext({
      headers: readerHeaders,
      ip: '127.0.0.1',
    });

    const pub = await invoker.invoke(readerCaller, {
      method: 'GET',
      path: '/v1/gateway-probe/public',
    });
    expect(pub.status).toBe(200);
    expect(pub.ok).toBe(true);
    expect(pub.etag).toBeTruthy();
    expect(pub.data).toEqual({ ok: true });

    const adminHit = await invoker.invoke(adminCaller, {
      method: 'GET',
      path: '/v1/gateway-probe/admin-only/hello',
    });
    expect(adminHit.status).toBe(200);
    expect(adminHit.data).toEqual({ item: 'hello' });

    // Caller without Access.open receives 403 from the real route guard.
    const denied = await invoker.invoke(readerCaller, {
      method: 'GET',
      path: '/v1/gateway-probe/admin-only/hello',
    });
    expect(denied.status).toBe(403);
    expect(denied.ok).toBe(false);

    // POST works without Origin header and respects Zod validation.
    const echo = await invoker.invoke(adminCaller, {
      method: 'POST',
      path: '/v1/gateway-probe/echo',
      body: { message: 'hi' },
    });
    expect(echo.status).toBe(201);
    expect(echo.data).toEqual({ echoed: 'hi' });

    // Excluded route, denylisted route, traversal, and recursion depth fail closed.
    await expect(
      invoker.invoke(adminCaller, {
        method: 'GET',
        path: '/v1/gateway-probe/hidden',
      }),
    ).rejects.toMatchObject({ response: { code: 'api_route_not_allowed' } });

    await expect(
      invoker.invoke(adminCaller, {
        method: 'POST',
        path: '/v1/auth/sign-in',
        body: {},
      }),
    ).rejects.toMatchObject({ response: { code: 'api_route_not_allowed' } });

    await expect(
      invoker.invoke(adminCaller, { method: 'GET', path: '/v1/../health' }),
    ).rejects.toMatchObject({ response: { code: 'invalid_api_path' } });

    await expect(
      invoker.invoke(
        { ...adminCaller, depth: 1 },
        { method: 'GET', path: '/v1/gateway-probe/public' },
      ),
    ).rejects.toMatchObject({ response: { code: 'agent_recursion_refused' } });
  });

  it.each([
    ['its own path', 'hidden', 'api_route_not_allowed'],
    ['a trailing slash', 'hidden/', 'api_route_not_allowed'],
    ['an encoded letter', 'hidde%6E', 'api_route_not_allowed'],
    ['text after a parameter', '7.csv', 'api_route_not_allowed'],
    ['a fragment', 'hidden/#', 'invalid_api_path'],
    ['a tab', 'hidden/\t', 'invalid_api_path'],
    ['a dot segment', 'hidden/.', 'invalid_api_path'],
  ])(
    'never runs an excluded route as its open neighbour: %s',
    async (_, path, code) => {
      await expect(
        invoker.invoke(extractCallerContext({ headers: readerHeaders }), {
          method: 'GET',
          path: `/v1/gateway-probe/${path}`,
        }),
      ).rejects.toMatchObject({ response: { code } });
    },
  );

  it.each(['optional', 'wildcard/a/b'])(
    'refuses an excluded route the catalog took for its open neighbour: %s',
    async (path) => {
      expect(
        await invoker.invoke(extractCallerContext({ headers: readerHeaders }), {
          method: 'GET',
          path: `/v1/gateway-probe/${path}`,
        }),
      ).toMatchObject({ status: 403, data: { code: 'api_route_not_allowed' } });
    },
  );

  it.each([
    ['a%2Fb%20%C3%A9', { item: 'a/b é' }],
    ['hidden/7', { under: '7' }],
  ])('runs the open neighbour itself: %s', async (path, data) => {
    expect(
      await invoker.invoke(extractCallerContext({ headers: readerHeaders }), {
        method: 'GET',
        path: `/v1/gateway-probe/${path}`,
      }),
    ).toMatchObject({ status: 200, data });
  });
});
