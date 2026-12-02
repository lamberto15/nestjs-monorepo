import { Injectable, Module } from '@nestjs/common';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { bootModules } from '../../../test/boot.js';
import { DatabaseModule } from '../database/database.module.js';
import { HealthModule } from './health.module.js';
import { ReadinessCheck } from './readiness.js';

/** A module's own process's check, down: asked only in that process. */
@ReadinessCheck({ name: 'connector', roles: ['connector'] })
@Injectable()
class ConnectorCheck {
  check() {
    return Promise.reject(new Error('the remote end is down'));
  }
}

@Module({ providers: [ConnectorCheck] })
class ConnectorModule {}

describe('health', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(DatabaseModule, HealthModule, ConnectorModule);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health is 200 when PostgreSQL answers', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      info: { database: { status: 'up' } },
    });
  });

  it('GET /health/ready is the same check', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      info: { database: { status: 'up' } },
    });
  });

  it('GET /health/live is 200 without asking the database', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', info: {} });
  });

  it("asks a role's check only in a process of that role", async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/health/ready' })).statusCode,
    ).toBe(200);
    process.env.APP_ROLE = 'connector';
    const connector = await bootModules(
      DatabaseModule,
      HealthModule,
      ConnectorModule,
    );
    delete process.env.APP_ROLE;
    try {
      const response = await connector.inject({
        method: 'GET',
        url: '/health/ready',
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { connector: { status: 'down' } },
        info: { database: { status: 'up' } },
      });
    } finally {
      await connector.close();
    }
  });
});
