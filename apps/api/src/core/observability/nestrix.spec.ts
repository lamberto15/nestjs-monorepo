import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { trace } from '@opentelemetry/api';
import {
  type CanActivate,
  Controller,
  type ExecutionContext,
  Get,
  Header,
  Module,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { createHttpAdapter } from '../http/http-setup.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { isUntraced, nestrixInstrument, nestrixModule } from './nestrix.js';
import { traceContext, traceUser } from './trace-user.js';
import { nestrixEnabled, observeConfigured } from './observability.config.js';
import {
  onTelemetryRejected,
  resetTelemetryHealth,
} from './telemetry-health.js';

describe('the caller on a trace', () => {
  it('records the principal by id, kind and tenant, and nothing for a guest', () => {
    const user = { kind: 'user', id: 'u1', tenantId: 't1', email: 'a@b.c' };
    expect(traceUser({ user })).toBe('u1');
    expect(traceContext({ user })).toEqual({
      'app.principal_kind': 'user',
      'tenant.id': 't1',
    });
    expect(traceUser({ user: null })).toBeUndefined();
    expect(traceContext({})).toEqual({
      'app.principal_kind': undefined,
      'tenant.id': undefined,
    });
  });
});

describe('switches', () => {
  it('turn Nestrix on only when Observe is not there to export', () => {
    const endpoint = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' };
    const observe = { OBSERVE_APP_KEY: 'k', OBSERVE_APP_SECRET: 's' };
    expect(nestrixEnabled({})).toBe(false);
    expect(observeConfigured({ OBSERVE_APP_KEY: 'k' })).toBe(false);
    expect(observeConfigured(observe)).toBe(true);
    expect(nestrixEnabled(endpoint)).toBe(true);
    expect(nestrixEnabled({ ...endpoint, ...observe })).toBe(false);
    expect(nestrixEnabled(observe)).toBe(false);
  });
});

describe('what is in no trace', () => {
  const probes = ['/health', '/health/ready'];
  const web = ['/', '/favicon.ico', '/customers/1', '/assets/index-a1.js'];
  const api = ['/v1/customers', '/files/a', '/.well-known/security.txt'];

  it("is a health probe, and the web app's own pages and files while it is served", () => {
    const all = [...probes, ...web, ...api];
    expect(all.filter((path) => isUntraced(path, '/srv/web'))).toEqual([
      ...probes,
      ...web,
    ]);
    // An API alone answers them with a 404, which is worth a look.
    expect(all.filter((path) => isUntraced(path))).toEqual(probes);
  });
});

/** As iam/auth's guard: the caller on `request.user`. */
class SignedInGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    context.switchToHttp().getRequest<{ user?: unknown }>().user = {
      kind: 'user',
      id: 'the-user-id',
      tenantId: 'the-tenant-id',
      email: 'someone@example.com',
    };
    return true;
  }
}

@Controller()
class PingController {
  constructor(private readonly metrics: MetricsService) {}

  @Get('ping')
  // As core/http/request-id.ts answers every request.
  @Header('X-Request-Id', 'the-request-id-1234')
  async ping() {
    this.metrics.databaseQuery.record(0.001);
    for (let i = 0; i < 100; i += 1) this.quick();
    await setTimeout(1);
    return 'ok';
  }

  quick() {
    return 'ok';
  }

  /** As much at once as fifty requests: 5 traces of 600 spans. */
  @Get('burst')
  burst() {
    const tracer = trace.getTracer('spec');
    for (let i = 0; i < 5; i += 1) {
      tracer.startActiveSpan('burst', { root: true }, (root) => {
        for (let j = 1; j < 600; j += 1) tracer.startSpan('burst').end();
        root.end();
      });
    }
  }

  @Get('fail')
  fail() {
    throw new Error('No answer from redis://app:hunter2@cache:6379');
  }

  @Get('health')
  health() {
    return 'ok';
  }
}

describe('Nestrix against a collector', () => {
  let collector: Server;
  const keys: (string | string[] | undefined)[] = [];
  const traces: string[] = [];

  beforeAll(async () => {
    collector = createServer((request, response) => {
      const body: Buffer[] = [];
      request.on('data', (chunk: Buffer) => body.push(chunk));
      request.on('end', () => {
        if (request.url === '/v1/traces') {
          keys.push(request.headers['x-collector-key']);
          traces.push(Buffer.concat(body).toString('latin1'));
        }
        // A collector that refuses the key: counted, never fatal.
        response.statusCode = 401;
        response.end();
      });
    });
    await new Promise<void>((resolve) =>
      collector.listen(0, '127.0.0.1', resolve),
    );
  });
  afterAll(() => new Promise((resolve) => collector.close(resolve)));

  it(
    'exports the trace of a request it served, by route and caller, without its secrets, and counts a refusal',
    { timeout: 30_000 },
    async () => {
      const { port } = collector.address() as AddressInfo;
      vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', `http://127.0.0.1:${port}`);
      vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'x-collector-key=the-key');
      vi.stubEnv('SERVICE_NAME', 'nestrix-spec');
      vi.stubEnv('OBSERVE_APP_KEY', '');

      @Module({
        imports: [
          ConfigModule.forRoot({ ignoreEnvFile: true }),
          nestrixModule(),
        ],
        controllers: [PingController],
        providers: [
          MetricsService,
          { provide: APP_GUARD, useClass: SignedInGuard },
        ],
      })
      class TestModule {}

      const app = await NestFactory.create<NestNodeApplication>(
        TestModule,
        createHttpAdapter(),
        { logger: false, instrument: nestrixInstrument() },
      );
      await app.listen(0, '127.0.0.1');
      const url = await app.getUrl();
      // An OIDC callback's query: the code and the state are secrets.
      await fetch(`${url}/ping?code=THE-CODE-1234&state=THE-STATE-5678&page=2`);
      await fetch(`${url}/fail`);
      await fetch(`${url}/burst`);
      await fetch(`${url}/health`);
      const refused: number[] = [];
      const stop = onTelemetryRejected((target, status) => {
        if (target === 'otlp') refused.push(status);
      });
      // Closing flushes what is buffered.
      await app.close();
      stop();
      resetTelemetryHealth();

      expect(refused).toContain(401);

      expect(keys).toContain('the-key');
      const exported = traces.join('\n');
      expect(exported).toContain('GET /ping');
      expect(exported).toContain('nestrix-spec');
      // The app's own methods, but not those called around every query.
      expect(exported).toContain('PingController.ping');
      expect(exported).not.toContain('MetricsService');
      // Nor those of microseconds, though the first one may take longer.
      expect(exported.split('PingController.quick').length).toBeLessThan(50);
      // None is lost of more spans at once than the default queue holds.
      expect(exported.split('burst').length).toBeGreaterThan(3_000);
      expect(exported).toContain('page=2');
      expect(exported).not.toContain('THE-CODE-1234');
      expect(exported).not.toContain('THE-STATE-5678');
      expect(exported).not.toContain('/health');
      // An error says what failed, its message and stack without the password.
      expect(exported).toContain('No answer from redis://app:');
      expect(exported).toContain('nestrix.spec.ts');
      expect(exported).not.toContain('hunter2');
      // The caller, by id, kind and tenant (TRACE_USERS, on by default); never their address.
      expect(exported).toContain('the-user-id');
      expect(exported).toContain('the-tenant-id');
      expect(exported).toContain('app.principal_kind');
      expect(exported).not.toContain('someone@example.com');
      // The response's request id, for the trace list's search.
      expect(exported).toContain('http.response.header.x-request-id');
      expect(exported).toContain('the-request-id-1234');
    },
  );
});
