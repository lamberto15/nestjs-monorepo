import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { eq } from 'drizzle-orm';
import type { Database } from '../../../src/core/database/database.js';
import { Tenancy } from '../../../src/core/tenancy/tenancy.service.js';
import { auditLog } from '../../../src/iam/audit/audit.tables.js';
import { accessModules, tenantWithAdmin } from '../../access.js';
import { apiClient } from '../../auth.js';
import { bootModules } from '../../boot.js';
import { KIOSK_TOKEN_HEADER, TestKiosksModule } from './test-kiosks.module.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.RATE_LIMIT_PER_CALLER = '4';
  // Counters of its own: a rerun within the minute starts from zero.
  process.env.REDIS_PREFIX = `test-kiosks-${process.pid}-${Date.now()}`;
});

// A delegated principal (iam/auth/delegated-principal.ts), declared by a
// module with its own verifier: what it reaches, what it is refused, and
// how the audit and the rate limit know it.
describe('delegated principals (e2e)', () => {
  let app: NestNodeApplication;
  let tenantId: string;
  let client: { id: string; headers: Record<string, string> };

  beforeAll(async () => {
    app = await bootModules(...accessModules(), TestKiosksModule);
    ({ tenantId } = await tenantWithAdmin(app));
    // Its own limit (the default is 4 here): it issues every test's tokens.
    const made = await apiClient(app, tenantId, { rateLimitPerMinute: 100 });
    client = { id: made.client.id, headers: made.headers };
  });
  afterAll(async () => {
    await app?.close();
  });

  /** A token the client had issued for one of its kiosks (or devices). */
  async function tokenFor(subject: string, type = 'kiosk') {
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/test-kiosks/tokens',
      headers: client.headers,
      payload: { type, subject },
    });
    expect(issued.statusCode).toBe(201);
    return { [KIOSK_TOKEN_HEADER]: issued.json<{ token: string }>().token };
  }
  const get = (url: string, headers: Record<string, string>) =>
    app.inject({ method: 'GET', url, headers });

  it("reaches its module's own route, in its client's tenant, with no role of its own", async () => {
    const res = await get('/v1/test-kiosks/own', await tokenFor('lobby'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      key: 'delegated:kiosk:lobby',
      tenantId,
      permissions: [],
    });
  });

  it('is refused every @Can.Anyone() route, and a policy route that does not name its type', async () => {
    const headers = await tokenFor('hall');
    for (const url of ['/v1/test-kiosks/anyone', '/v1/test-kiosks/unnamed']) {
      const res = await get(url, headers);
      expect(res.statusCode, url).toBe(403);
      expect(res.json<{ code: string }>().code, url).toBe(
        'delegated_principal_refused',
      );
    }
  });

  it('counts as no credentials on a user-only route (the access API, who am I)', async () => {
    const headers = await tokenFor('door');
    for (const url of ['/v1/auth/me', '/v1/access/roles', '/v1/access/users']) {
      expect((await get(url, headers)).statusCode, url).toBe(401);
    }
  });

  it('reaches @Can.Anyone() routes when its declaration opts in, and still no policy route of another module', async () => {
    const headers = await tokenFor('d1', 'device');
    const anyone = await get('/v1/test-kiosks/anyone', headers);
    expect(anyone.statusCode).toBe(200);
    expect(anyone.json()).toEqual({ key: 'delegated:device:d1' });
    expect((await get('/v1/test-kiosks/unnamed', headers)).statusCode).toBe(
      403,
    );
  });

  it('is refused when no module declares its type', async () => {
    const res = await get('/v1/test-kiosks/own', await tokenFor('x', 'ghost'));
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe(
      'delegated_principal_undeclared',
    );
  });

  it('is the audit actor, labelled with the client it acts for', async () => {
    await get('/v1/test-kiosks/own', await tokenFor('audited'));
    const [entry] = await app
      .get(Tenancy)
      .run(tenantId, () =>
        app
          .get<Database>(getDrizzleToken())
          .select()
          .from(auditLog)
          .where(eq(auditLog.actor, 'delegated:kiosk:audited')),
      );
    expect(entry).toMatchObject({
      action: 'kiosk.used',
      actorLabel: `kiosk audited (for client:${client.id})`,
    });
  });

  it('has a per-caller limit of its own, not its client’s nor another kiosk’s', async () => {
    const one = await tokenFor('busy');
    for (let i = 0; i < 4; i++) {
      expect((await get('/v1/test-kiosks/own', one)).statusCode).toBe(200);
    }
    const refused = await get('/v1/test-kiosks/own', one);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after-user']).toBeDefined();
    expect(
      (await get('/v1/test-kiosks/own', await tokenFor('calm'))).statusCode,
    ).toBe(200);
  });
});
