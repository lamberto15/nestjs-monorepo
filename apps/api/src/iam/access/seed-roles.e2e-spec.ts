import { Module } from '@nestjs/common';
import { getDrizzleToken } from '@nestjs/drizzle';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { and, eq } from 'drizzle-orm';
import {
  accessModules,
  roleIds,
  tenantWithAdmin,
} from '../../../test/access.js';
import { bootModules } from '../../../test/boot.js';
import type { Database } from '../../core/database/database.js';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import { auditLog } from '../audit/audit.tables.js';
import { AccessModule } from './access.module.js';
import { AccessSeeder } from './access.seeder.js';
import { rolePermissions } from './access.tables.js';
import { definePermissions } from './permissions.js';

vi.hoisted(() => {
  process.env.SCHEDULER = 'off';
  process.env.REDIS_PREFIX = `test-seed-roles-${process.pid}-${Date.now()}`;
  process.env.ADMIN_PASSWORD = 'correct horse battery staple';
  process.env.ADMIN_ONBOARDING = 'off';
});

const read = { subject: 'Gadget', action: 'read', conditions: [] };
const update = { subject: 'Gadget', action: 'update', conditions: [] };

/** This release's seed roles: editor reads and updates, viewer reads. */
@Module({
  imports: [
    AccessModule.forFeature(
      definePermissions({
        subjects: { Gadget: { actions: { read: [], update: [] } } },
        seedRoles: [
          { key: 'editor', permissions: [read, update] },
          { key: 'viewer', permissions: [read] },
        ],
      }),
    ),
  ],
})
class GadgetsModule {}

describe('seed roles in existing tenants (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    app = await bootModules(...accessModules(), GadgetsModule);
  });
  afterAll(() => app?.close());

  const db = () => app.get<Database>(getDrizzleToken());
  const permissionsOf = (tenantId: string, roleId: string) =>
    app.get(Tenancy).run(tenantId, async () =>
      (
        await db()
          .select({
            subject: rolePermissions.subject,
            action: rolePermissions.action,
          })
          .from(rolePermissions)
          .where(eq(rolePermissions.roleId, roleId))
      )
        .map((row) => `${row.subject}.${row.action}`)
        .sort(),
    );
  const added = (tenantId: string) =>
    app
      .get(Tenancy)
      .run(tenantId, () =>
        db()
          .select({ actor: auditLog.actor, targetId: auditLog.targetId })
          .from(auditLog)
          .where(eq(auditLog.action, 'role.seed-permissions-added')),
      );

  it("adds a release's seed permissions to untouched seed roles, never back to an edited one", async () => {
    const { tenantId, admin } = await tenantWithAdmin(app);
    const [editor, viewer] = await roleIds(app, tenantId, 'editor', 'viewer');
    // Made by an earlier release: editor without `update`.
    await app.get(Tenancy).run(tenantId, () =>
      db()
        .delete(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, editor!),
            eq(rolePermissions.action, 'update'),
          ),
        ),
    );
    // An administrator takes `read` from viewer.
    const saved = await app.inject({
      method: 'PATCH',
      url: `/v1/access/roles/${viewer}`,
      headers: admin.headers,
      payload: { name: 'Viewer', permissions: [] },
    });
    expect(saved.statusCode).toBe(204);

    await app.get(AccessSeeder).reconcileSeedRoles();
    expect(await permissionsOf(tenantId, editor!)).toEqual([
      'Gadget.read',
      'Gadget.update',
    ]);
    expect(await permissionsOf(tenantId, viewer!)).toEqual([]);
    expect(await added(tenantId)).toEqual([
      { actor: 'system:seed', targetId: editor },
    ]);

    // Again: nothing left to add, nothing added twice.
    await app.get(AccessSeeder).reconcileSeedRoles();
    expect(await permissionsOf(tenantId, editor!)).toEqual([
      'Gadget.read',
      'Gadget.update',
    ]);
    expect(await added(tenantId)).toHaveLength(1);
  });
});
