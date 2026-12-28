import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { z } from 'zod';
import {
  accessModules,
  member,
  tenantWithAdmin,
} from '../../../test/access.js';
import { apiClient } from '../../../test/auth.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { AccessModule } from '../../iam/access/access.module.js';
import { apiClientRoles } from '../../iam/access/access.tables.js';
import { definePermissions } from '../../iam/access/permissions.js';
import { SettingsModule } from './settings.module.js';
import { defineSettings, setting } from './settings.types.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.REDIS_PREFIX = `test-setting-permission-${process.pid}-${Date.now()}`;
  process.env.ADMIN_ONBOARDING = 'off';
  process.env.DATA_ENCRYPTION_KEYS = Buffer.alloc(32, 7).toString('base64');
});

const permission = { subject: 'TestLimit', action: 'set' };
const LIMIT = setting({
  key: 'testOwn.limit',
  label: 'Limit',
  schema: z.int(),
  default: 5,
  scopes: ['tenant', 'unit', 'user'],
  permission,
});
const TOKEN = setting({
  key: 'testOwn.token',
  label: 'Token',
  schema: z.string().max(200),
  default: '',
  secret: true,
  permission,
});
const PLAIN = setting({
  key: 'testOwn.plain',
  label: 'Plain',
  schema: z.int(),
  default: 1,
});

@Module({
  imports: [
    AccessModule.forFeature(
      definePermissions({ subjects: { TestLimit: { actions: { set: [] } } } }),
    ),
    SettingsModule.forFeature(defineSettings([LIMIT, TOKEN, PLAIN])),
  ],
})
class TestOwnModule {}

type Headers = Record<string, string>;

describe('a setting with a permission of its own (e2e)', () => {
  let app: NestNodeApplication;
  let tenantId: string;
  let admin: Headers;
  /** Setting.read and Setting.update, not the setting's own permission. */
  let settingsManager: Headers;
  /** The setting's permission and Setting.read, not Setting.update. */
  let limitKeeper: Headers;
  let settingsRole: string;
  let limitRole: string;

  beforeAll(async () => {
    app = await bootModules(...accessModules(), TestOwnModule);
    const tenant = await tenantWithAdmin(app);
    tenantId = tenant.tenantId;
    admin = tenant.admin.headers;
    const read = { subject: 'Setting', action: 'read', conditions: [] };
    settingsRole = await role('Settings', [
      read,
      { subject: 'Setting', action: 'update', conditions: [] },
    ]);
    limitRole = await role('Limits', [read, { ...permission, conditions: [] }]);
    settingsManager = (await member(app, tenantId, [settingsRole])).headers;
    limitKeeper = (await member(app, tenantId, [limitRole])).headers;
  });
  afterAll(() => app?.close());

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Headers,
    payload?: object,
  ) => app.inject({ method, url, headers, ...(payload && { payload }) });

  async function role(name: string, permissions: object[]) {
    const response = await call('POST', '/v1/access/roles', admin, {
      name,
      description: name,
      permissions,
    });
    expect(response.statusCode).toBe(201);
    return response.json().id as string;
  }

  async function client(roleId: string, unitId: string | null = null) {
    const created = await apiClient(app, tenantId, { unitId });
    await app
      .get(Tenancy)
      .run(tenantId, () =>
        app
          .get<Database>(getDrizzleToken())
          .insert(apiClientRoles)
          .values({ clientId: created.client.id, roleId }),
      );
    return created;
  }

  /** Every way the routes write a setting, as this caller. */
  const writes = async (headers: Headers, key: string, scopeId: string) => [
    (await call('PUT', `/v1/settings/${key}`, headers, { value: 7 }))
      .statusCode,
    (
      await call('PUT', `/v1/settings/${key}`, headers, {
        scope: 'user',
        scopeId,
        value: 7,
      })
    ).statusCode,
    (await call('DELETE', `/v1/settings/${key}`, headers)).statusCode,
    (
      await call(
        'DELETE',
        `/v1/settings/${key}?scope=user&scopeId=${scopeId}`,
        headers,
      )
    ).statusCode,
    (await call('PUT', `/v1/settings/${key}/mine`, headers, { value: 7 }))
      .statusCode,
    (await call('DELETE', `/v1/settings/${key}/mine`, headers)).statusCode,
  ];
  const view = async (headers: Headers, key: string) =>
    (await call('GET', `/v1/settings/${key}`, headers)).json();
  const someone = async () => `user:${(await member(app, tenantId)).id}`;

  it('refuses Setting.update without the permission, on every way of writing', async () => {
    expect(await writes(settingsManager, LIMIT.key, await someone())).toEqual(
      Array(6).fill(403),
    );
    expect(await view(settingsManager, LIMIT.key)).toMatchObject({
      value: 5,
      source: 'default',
      canEdit: false,
      canSetMine: false,
    });
    // A setting without a permission stays as it was.
    expect(
      (
        await call('PUT', `/v1/settings/${PLAIN.key}`, settingsManager, {
          value: 2,
        })
      ).statusCode,
    ).toBe(200);
  });

  it('lets the permission write it, without Setting.update, and nothing else', async () => {
    expect(await writes(limitKeeper, LIMIT.key, await someone())).toEqual([
      200, 200, 204, 204, 200, 200,
    ]);
    expect(await view(limitKeeper, LIMIT.key)).toMatchObject({
      canEdit: true,
      canSetMine: true,
      canEditPlatform: false,
    });
    expect(await view(limitKeeper, PLAIN.key)).toMatchObject({
      canEdit: false,
    });
    expect(
      (
        await call('PUT', `/v1/settings/${PLAIN.key}`, limitKeeper, {
          value: 3,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call('PUT', `/v1/settings/${LIMIT.key}/platform`, limitKeeper, {
          value: 3,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('holds API clients to the same: the permission writes, nothing else, never a unit-limited one', async () => {
    const scopeId = await someone();
    const without = await client(settingsRole);
    expect(await writes(without.headers, LIMIT.key, scopeId)).toEqual(
      Array(6).fill(403),
    );
    expect(await view(without.headers, LIMIT.key)).toMatchObject({
      canEdit: false,
    });
    const holder = await client(limitRole);
    expect(await writes(holder.headers, LIMIT.key, scopeId)).toEqual([
      200, 200, 204, 204, 200, 200,
    ]);
    expect(await view(holder.headers, LIMIT.key)).toMatchObject({
      canEdit: true,
    });
    expect(
      (
        await call('PUT', `/v1/settings/${PLAIN.key}`, holder.headers, {
          value: 3,
        })
      ).statusCode,
    ).toBe(403);
    const unit = await call('POST', '/v1/access/organizational-units', admin, {
      type: 'team',
      name: `Unit ${randomUUID().slice(0, 8)}`,
    });
    expect(unit.statusCode).toBe(201);
    const limited = await client(limitRole, unit.json().id as string);
    expect(await writes(limited.headers, LIMIT.key, scopeId)).toEqual(
      Array(6).fill(403),
    );
    expect(await view(limited.headers, LIMIT.key)).toMatchObject({
      canEdit: false,
    });
  });

  it('keeps another tenant apart', async () => {
    await call('PUT', `/v1/settings/${LIMIT.key}`, limitKeeper, { value: 9 });
    const other = await tenantWithAdmin(app);
    // Their administrator holds the permission, in their tenant alone.
    expect(
      await writes(other.admin.headers, LIMIT.key, await someone()),
    ).toEqual([200, 404, 204, 404, 200, 200]);
    expect(await view(limitKeeper, LIMIT.key)).toMatchObject({
      value: 9,
      source: 'tenant',
    });
  });

  it('never shows a secret, to who may write it either', async () => {
    const written = await call(
      'PUT',
      `/v1/settings/${TOKEN.key}`,
      limitKeeper,
      { value: 'sk-own-permission' },
    );
    expect(written.statusCode).toBe(200);
    expect(written.body).not.toContain('sk-own-permission');
    expect((await call('GET', '/v1/settings', limitKeeper)).body).not.toContain(
      'sk-own-permission',
    );
  });
});
