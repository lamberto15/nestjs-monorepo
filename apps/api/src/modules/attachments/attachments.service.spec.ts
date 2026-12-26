import { ConflictException, NotFoundException } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { StorageDisk } from '@nestjs/storage';
import { Test } from '@nestjs/testing';
import { AccessService } from '../../iam/access/access.service.js';
import { MembersService } from '../../iam/access/members.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { LegalHoldsService } from '../../iam/holds/holds.service.js';
import { SubscriptionsService } from '../notifications/subscriptions.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import { Records } from '../records/records.service.js';
import { StoredFiles } from '../storage/storage.release.js';
import { attachmentsConfig } from './attachments.config.js';
import { AttachmentsRepository } from './attachments.repository.js';
import { AttachmentsService } from './attachments.service.js';

/** AttachmentsService's rules on a stubbed repository: no database. */
describe('AttachmentsService', () => {
  const repository = {
    find: vi.fn(),
    versionKeys: vi.fn(),
    deleteUnlocked: vi.fn(),
    versionKeysOfRecords: vi.fn(),
    deleteOfRecords: vi.fn(),
  };
  const files = { release: vi.fn() };
  const disk = { delete: vi.fn() };
  const audit = { record: vi.fn() };
  const holds = { assertNotHeld: vi.fn() };
  const access = { redact: vi.fn(), usersWhoCan: vi.fn() };
  const members = { active: vi.fn() };
  const users = { inTenant: vi.fn() };
  const subscriptions = { watchers: vi.fn() };
  const realtime = { toPrincipals: vi.fn() };
  const user = { kind: 'user', id: 'u1', tenantId: 't1' } as UserPrincipal;
  const file = {
    id: 'a1',
    subject: 'Note',
    recordId: 'r1',
    key: 'tenants/t1/attachments/a1.pdf',
    name: 'a.pdf',
    size: 1,
    contentType: 'application/pdf',
    uploadedBy: 'user:u1',
    locked: false,
    fields: null,
    renditions: {},
  };
  let service: AttachmentsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    disk.delete.mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({
      providers: [
        AttachmentsService,
        { provide: AttachmentsRepository, useValue: repository },
        { provide: StoredFiles, useValue: files },
        { provide: StorageDisk, useValue: disk },
        { provide: AuditService, useValue: audit },
        { provide: LegalHoldsService, useValue: holds },
        { provide: AccessService, useValue: access },
        { provide: MembersService, useValue: members },
        { provide: UsersRepository, useValue: users },
        { provide: SubscriptionsService, useValue: subscriptions },
        { provide: Realtime, useValue: realtime },
        {
          provide: Records,
          useValue: {
            find: () => ({ store: { findOne: async () => ({ id: 'r1' }) } }),
            of: () => ({ store: { filesChanging: vi.fn() } }),
          },
        },
        { provide: attachmentsConfig.KEY, useValue: {} },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(AttachmentsService);
  });

  it('answers 404 for an attachment that is not there', async () => {
    await expect(service.findReadable(user, 'a1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('never removes an issued document', async () => {
    repository.find.mockResolvedValue({ ...file, locked: true });
    await expect(service.remove(user, 'a1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(repository.deleteUnlocked).not.toHaveBeenCalled();
  });

  it('removes its uploader’s file with its versions, audited', async () => {
    repository.find.mockResolvedValue(file);
    repository.versionKeys.mockResolvedValue(['v1']);
    repository.deleteUnlocked.mockResolvedValue(file);
    await service.remove(user, 'a1');
    expect(audit.record).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ action: 'attachment.removed' }),
    );
    // Released in the delete's transaction (the outbox retries it), not deleted here.
    expect(files.release).toHaveBeenCalledWith([file.key, 'v1']);
    expect(disk.delete).not.toHaveBeenCalled();
  });

  it('pushes a change to the watchers who may read the record, with no query per watcher', async () => {
    subscriptions.watchers.mockResolvedValue([
      'user:u2',
      'client:c1',
      'user:u3',
      'user:u1',
    ]);
    members.active.mockResolvedValue(['u1', 'u2']);
    access.usersWhoCan.mockResolvedValue(['u2']);
    service.changed(user, file, file.id, 'removed');
    await vi.waitFor(() => expect(realtime.toPrincipals).toHaveBeenCalled());
    expect(members.active).toHaveBeenCalledWith(['u1', 'u2', 'u3']);
    expect(access.usersWhoCan).toHaveBeenCalledWith(
      ['u1', 'u2'],
      'read',
      'Note',
      { id: 'r1' },
    );
    expect(users.inTenant).not.toHaveBeenCalled();
    expect(realtime.toPrincipals).toHaveBeenCalledWith(
      [{ kind: 'user', id: 'u2' }],
      expect.anything(),
      expect.objectContaining({ attachmentId: 'a1', action: 'removed' }),
    );
  });

  it('releases the files of records gone for good', async () => {
    repository.versionKeysOfRecords.mockResolvedValue(['v1']);
    repository.deleteOfRecords.mockResolvedValue([file]);
    await service.forget('Note', ['r1']);
    expect(files.release).toHaveBeenCalledWith([file.key, 'v1']);
  });
});
