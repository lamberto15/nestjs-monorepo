import { TransactionHost } from '@nestjs-cls/transactional';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service.js';
import type { UserPrincipal } from '../auth/principal.js';
import { AccessService } from './access.service.js';
import { PermissionCatalog } from './permission-catalog.js';
import { ALL } from './permissions.js';
import { RolesRepository } from './roles.repository.js';
import { RolesService } from './roles.service.js';

/** RolesService's rules on a stubbed repository: no database. */
describe('RolesService', () => {
  const repository = {
    findById: vi.fn(),
    existingIds: vi.fn(),
    lock: vi.fn(),
    lockByKey: vi.fn(),
    administrators: vi.fn(),
    permissionsOf: vi.fn(),
    permissionRowsOf: vi.fn(),
    memberCounts: vi.fn(),
    roleIdsOfUser: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    untouchedSeedRoles: vi.fn(),
    insertPermissions: vi.fn(),
  };
  const access = { permissions: vi.fn(), invalidate: vi.fn() };
  const catalog = {
    validate: vi.fn((permission: object) => ({ ok: true, value: permission })),
    seedRoles: [] as { key: string; permissions: object[] }[],
  };
  const audit = { record: vi.fn() };
  const actor = { kind: 'user', id: 'me' } as UserPrincipal;
  const note = { subject: 'Note', action: 'read', conditions: [] };
  let service: RolesService;

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        RolesService,
        { provide: RolesRepository, useValue: repository },
        { provide: AccessService, useValue: access },
        { provide: PermissionCatalog, useValue: catalog },
        { provide: AuditService, useValue: audit },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    }).compile();
    service = moduleRef.get(RolesService);
    repository.permissionRowsOf.mockResolvedValue([]);
    repository.memberCounts.mockResolvedValue([]);
    repository.permissionsOf.mockResolvedValue([]);
  });

  it('answers 404 for a role that is not there', async () => {
    repository.findById.mockResolvedValue(undefined);
    await expect(service.get('r9')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('never edits nor deletes the built-in Administrator role', async () => {
    repository.findById.mockResolvedValue({ id: 'r1', system: true });
    await expect(
      service.update(actor, 'r1', { name: 'X', permissions: [] }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(service.remove(actor, 'r1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(repository.delete).not.toHaveBeenCalled();
  });

  it('lets nobody grant what they do not hold without conditions', async () => {
    access.permissions.mockResolvedValue([
      { ...note, conditions: [{ key: 'mine' }] },
    ]);
    await expect(service.checkGrant(actor, [note])).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.checkGrant(actor, [ALL])).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    access.permissions.mockResolvedValue([ALL]);
    await expect(service.checkGrant(actor, [note])).resolves.toEqual([note]);
  });

  it('refuses a role of another tenant or none', async () => {
    repository.existingIds.mockResolvedValue(['r1']);
    await expect(
      service.checkRoleGrant(actor, ['r1', 'r2']),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('leaves a tenant administered as before a change, under the built-in role’s lock', async () => {
    const lasting = { userId: 'a', expiresAt: null };
    const ending = { userId: 'b', expiresAt: new Date() };
    for (const [before, after, refused] of [
      [[lasting], [], true],
      [[lasting, ending], [ending], true],
      [[ending], [], true],
      [[lasting, ending], [lasting], false],
      [[ending], [ending], false],
      [[], [], false],
    ] as const) {
      repository.administrators
        .mockResolvedValueOnce(before)
        .mockResolvedValueOnce(after);
      const change = vi.fn();
      const error: unknown = await service
        .keepingAnAdministrator(change)
        .catch((thrown: unknown) => thrown);
      expect(error instanceof ConflictException).toBe(refused);
      expect(change).toHaveBeenCalledOnce();
    }
    expect(repository.lockByKey).toHaveBeenCalledWith('administrator');
  });

  it('checks If-Match under the role’s lock, changing nothing on a stale one', async () => {
    repository.findById.mockResolvedValue({ id: 'r1', system: false });
    access.permissions.mockResolvedValue([ALL]);
    await expect(
      service.update(
        actor,
        'r1',
        { name: 'X', permissions: [] },
        undefined,
        '"stale"',
      ),
    ).rejects.toMatchObject({ status: 412 });
    expect(repository.lock).toHaveBeenCalledWith('r1');
    expect(repository.update).not.toHaveBeenCalled();
  });

  describe('reconcileSeedRoles', () => {
    const scoped = {
      subject: 'Note',
      action: 'read',
      conditions: [{ key: 'named', params: { a: 1, b: 2 } }],
      fields: ['title', 'body'],
    };
    const system = { kind: 'system', id: 'seed' } as never;

    it('adds what an untouched seed role lacks, once, and audits it', async () => {
      catalog.seedRoles = [
        { key: 'editor', permissions: [note, scoped, note] },
        { key: 'viewer', permissions: [note] },
      ];
      repository.untouchedSeedRoles.mockResolvedValue([
        { id: 'e', key: 'editor' },
        { id: 'v', key: 'viewer' },
      ]);
      // Stored as the database gives it back: keys and lists reordered.
      repository.permissionRowsOf.mockResolvedValue([
        {
          roleId: 'e',
          ...scoped,
          conditions: [{ params: { b: 2, a: 1 }, key: 'named' }],
          fields: ['body', 'title'],
        },
        { roleId: 'v', ...note, fields: null },
      ]);
      expect(await service.reconcileSeedRoles(system)).toEqual([
        { key: 'editor', permissions: [note] },
      ]);
      expect(repository.insertPermissions).toHaveBeenCalledExactlyOnceWith(
        'e',
        [note],
      );
      expect(audit.record).toHaveBeenCalledWith(system, {
        action: 'role.seed-permissions-added',
        targetType: 'role',
        targetId: 'e',
        details: { key: 'editor', permissions: [note] },
      });
      expect(access.invalidate).toHaveBeenCalled();
    });

    it('changes nothing when no seed role is untouched', async () => {
      catalog.seedRoles = [{ key: 'editor', permissions: [note] }];
      repository.untouchedSeedRoles.mockResolvedValue([]);
      expect(await service.reconcileSeedRoles(system)).toEqual([]);
      expect(repository.insertPermissions).not.toHaveBeenCalled();
      expect(access.invalidate).not.toHaveBeenCalled();
    });
  });
});
