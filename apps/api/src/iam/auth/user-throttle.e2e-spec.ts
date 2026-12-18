import { Controller, Get, Module, VERSION_NEUTRAL } from '@nestjs/common';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { SkipThrottle } from '@nestjs/throttler';
import { Can } from '@nestjs/authorization';
import { apiClient, authModules, signedInUser } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';

// Read when the module loads: before the imports run.
vi.hoisted(() => {
  process.env.RATE_LIMIT_PER_CALLER = '2';
});

@Controller({ path: 'probe', version: VERSION_NEUTRAL })
class ProbeController {
  @Get('plain')
  @Can.Anyone()
  plain() {
    return { ok: true };
  }

  @Get('skipped')
  @Can.Anyone()
  @SkipThrottle()
  skipped() {
    return { ok: true };
  }

  @Get('user-skipped')
  @Can.Anyone()
  @SkipThrottle({ user: true })
  userSkipped() {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('the default limit per signed-in caller (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(...authModules(), ProbeModule);
  });
  afterAll(async () => {
    await app.close();
  });

  it('counts every route per caller, not per address', async () => {
    const one = await signedInUser(app);
    const hit = (headers: Record<string, string>, url = '/probe/plain') =>
      app.inject({ method: 'GET', url, headers });
    expect((await hit(one.headers)).statusCode).toBe(200);
    expect((await hit(one.headers)).statusCode).toBe(200);
    const refused = await hit(one.headers);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after-user']).toBeDefined();
    // The standard header too, which clients back off on.
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // Another user from the same address has a counter of their own.
    const other = await signedInUser(app);
    expect((await hit(other.headers)).statusCode).toBe(200);
  });

  it("counts an API client against its own limit when it has one, the default's otherwise", async () => {
    const { tenantId } = await signedInUser(app);
    const own = await apiClient(app, tenantId, { rateLimitPerMinute: 4 });
    const plain = await apiClient(app, tenantId);
    const hit = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/probe/plain', headers });
    for (let i = 0; i < 4; i++) {
      expect((await hit(own.headers)).statusCode).toBe(200);
    }
    expect((await hit(own.headers)).statusCode).toBe(429);
    expect((await hit(plain.headers)).statusCode).toBe(200);
    expect((await hit(plain.headers)).statusCode).toBe(200);
    expect((await hit(plain.headers)).statusCode).toBe(429);
  });

  it.each(['/probe/skipped', '/probe/user-skipped'])(
    'skips a route that skips throttling, or only this limit (%s)',
    async (url) => {
      const { headers } = await signedInUser(app);
      for (let i = 0; i < 4; i++) {
        const res = await app.inject({ method: 'GET', url, headers });
        expect(res.statusCode).toBe(200);
      }
    },
  );
});
