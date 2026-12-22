import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { AutomationsRepository } from './automations.repository.js';
import { AutomationsService, waitingKey } from './automations.service.js';

// @Transactional() needs the CLS plugin: here the methods run as written.
vi.mock('@nestjs-cls/transactional', async (actual) => ({
  ...(await actual<object>()),
  Transactional: () => () => undefined,
}));

/** AutomationsService's rules on a stubbed repository: no database. */
describe('AutomationsService', () => {
  const repository = {
    findById: vi.fn(),
    runsSince: vi.fn(),
    countRunsSince: vi.fn(),
    countWaiting: vi.fn(),
    disable: vi.fn(),
    insertRun: vi.fn(),
    update: vi.fn(),
  };
  const user = { kind: 'user', id: 'user-1' } as UserPrincipal;
  const rule = {
    id: 'a1',
    version: 3,
    status: 'active',
    failures: 2,
  };
  let service: AutomationsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        AutomationsService,
        { provide: AutomationsRepository, useValue: repository },
      ],
    })
      // Records, actions, access, audit, users and tenancy: unused by these rules.
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(AutomationsService);
  });

  it('answers 404 for a rule the tenant does not have', async () => {
    repository.findById.mockResolvedValue(undefined);
    await expect(service.get('a9')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses to activate an active rule', async () => {
    repository.findById.mockResolvedValue(rule);
    await expect(
      service.activate(user, 'a1', { version: 3 }),
    ).rejects.toMatchObject({ response: { code: 'automation_active' } });
    expect(repository.update).not.toHaveBeenCalled();
  });

  describe('turn', () => {
    const minutes = (n: number) => n * 60_000;
    /** Minutes until a run's turn: `done` runs, one every half minute until now, and `waiting` ones. */
    const turn = async (done: number, waiting: number, key = 'record') => {
      const now = Date.now();
      repository.countWaiting.mockResolvedValue(waiting);
      repository.runsSince.mockResolvedValue(
        Array.from({ length: done }, (_, i) => ({
          recordId: `r${i}`,
          createdAt: new Date(now - minutes(i / 2)),
        })),
      );
      const at = await service.turn(rule as never, 'r1', { key });
      return at && Math.round((at.getTime() - now) / minutes(0.5)) / 2;
    };

    beforeEach(() => repository.countRunsSince.mockResolvedValue(100));

    it('is now while the hour has room for those that wait and this one', async () => {
      expect(await turn(0, 0)).toBeUndefined();
      expect(await turn(99, 0)).toBeUndefined();
      expect(await turn(30, 69)).toBeUndefined();
    });

    it('is an hour after the run a hundred before it, the waiting ones counted', async () => {
      expect(await turn(100, 0)).toBe(10.5);
      expect(await turn(100, 1)).toBe(11);
      expect(await turn(100, 99)).toBe(60);
      expect(await turn(100, 100)).toBe(70.5);
      expect(await turn(30, 100)).toBe(60);
    });

    it('has come for a run that waited, unless others that come as late filled the hour', async () => {
      const waited = waitingKey(rule as never);
      expect(await turn(99, 5, waited)).toBeUndefined();
      expect(await turn(100, 5, waited)).toBe(10.5);
    });

    it('never comes when the day is full, which is no failure of the rule', async () => {
      expect(await turn(100, 1899)).toBeDefined();
      await expect(turn(100, 1900)).rejects.toMatchObject({
        message: 'run_limit',
        counts: false,
      });
    });
  });

  it('disables a rule once, however many runs ask for it', async () => {
    repository.disable.mockResolvedValue(undefined);
    // The audit and the notifications are empty stubs: a call would throw.
    await expect(
      service.setDisabled(rule as never, 'failing', user),
    ).resolves.toBeUndefined();
  });

  it('counts failures in a row but those of the record alone, and a success starts over', async () => {
    await expect(
      service.recordRun(rule as never, 'r1', [], 'boom'),
    ).resolves.toBe(3);
    expect(repository.update).toHaveBeenLastCalledWith(
      'a1',
      expect.objectContaining({ lastStatus: 'failed', failures: 3 }),
    );
    await expect(
      service.recordRun(rule as never, 'r1', [], 'boom', false),
    ).resolves.toBe(0);
    expect(repository.update).toHaveBeenLastCalledWith(
      'a1',
      expect.objectContaining({ lastStatus: 'failed', failures: undefined }),
    );
    await expect(
      service.recordRun(rule as never, 'r1', [], null),
    ).resolves.toBe(0);
    expect(repository.insertRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ ruleVersion: 3, status: 'succeeded' }),
    );
  });
});
