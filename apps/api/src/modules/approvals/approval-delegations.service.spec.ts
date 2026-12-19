import { HttpException, type HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { SettingsService } from '../settings/settings.service.js';
import { ApprovalDelegationsRepository } from './approval-delegations.repository.js';
import { ApprovalDelegationsService } from './approval-delegations.service.js';
import { ApprovalEngine } from './approval-engine.service.js';

vi.mock('@nestjs-cls/transactional', async (actual) => ({
  ...(await actual<typeof import('@nestjs-cls/transactional')>()),
  // `@Transactional()` without a CLS context: the method itself.
  Transactional: () => () => undefined,
}));

/** ApprovalDelegationsService's rules on a stubbed repository: no database. */
describe('ApprovalDelegationsService', () => {
  const repository = {
    findActiveMember: vi.fn(),
    insert: vi.fn(),
    deleteGiven: vi.fn(),
  };
  const audit = { record: vi.fn() };
  // The engine's own rule, on a stub that only makes its problem.
  const engine = Object.assign(
    Object.create(ApprovalEngine.prototype) as ApprovalEngine,
    {
      problem: (status: HttpStatus, code: string) =>
        new HttpException({ code }, status),
      text: (key: string) => key,
    },
  );
  const member = {
    kind: 'user',
    id: 'member-1',
    name: 'Mia',
    impersonator: { id: 'admin-1', email: 'admin@example.com' },
  } as UserPrincipal;
  let service: ApprovalDelegationsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ApprovalDelegationsService,
        { provide: ApprovalDelegationsRepository, useValue: repository },
        { provide: AuditService, useValue: audit },
        { provide: SettingsService, useValue: { get: async () => 90 } },
        { provide: ApprovalEngine, useValue: engine },
      ],
    }).compile();
    service = moduleRef.get(ApprovalDelegationsService);
  });

  it('refuses a delegation made while impersonating: the administrator would decide as the member', async () => {
    repository.findActiveMember.mockResolvedValue({ id: 'admin-1' });
    await expect(
      service.create(member, {
        toUserId: 'admin-1',
        startsAt: new Date().toISOString(),
        endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'approval_impersonation' },
    });
    expect(repository.insert).not.toHaveBeenCalled();
  });

  it("refuses ending the member's delegation while impersonating", async () => {
    await expect(service.remove(member, 'd1')).rejects.toMatchObject({
      status: 403,
    });
    expect(repository.deleteGiven).not.toHaveBeenCalled();
  });
});
