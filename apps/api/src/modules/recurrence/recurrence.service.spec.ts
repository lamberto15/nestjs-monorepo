import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { Test } from '@nestjs/testing';
import { AccessService } from '../../iam/access/access.service.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type {
  RequestPrincipal,
  SystemPrincipal,
} from '../../iam/auth/principal.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { CalendarsService } from '../calendars/calendars.service.js';
import { RecurrenceRepository } from './recurrence.repository.js';
import { RecurrenceService } from './recurrence.service.js';
import type { RecordScheduleRow } from './recurrence.tables.js';
import { ScheduleTargets } from './recurrence.targets.js';

/** RecurrenceService's rules on a stubbed repository: no database. */
describe('RecurrenceService', () => {
  const repository = {
    findOwn: vi.fn(),
    lock: vi.fn(),
    update: vi.fn(),
    insertRun: vi.fn(),
    findClient: vi.fn(),
  };
  const targets = { find: vi.fn() };
  const access = { can: vi.fn(), forbiddenFields: vi.fn() };
  const audit = { record: vi.fn() };
  const users = { inTenant: vi.fn() };
  const calendars = { row: vi.fn(), addWorkingMinutes: vi.fn() };
  const user = { kind: 'user', id: 'user-1' } as RequestPrincipal;
  const system = { kind: 'system', id: 'record-schedules' } as SystemPrincipal;
  const now = new Date('2026-11-25T10:00:00Z');
  const schedule = {
    id: 's1',
    owner: 'client:c1',
    tenantId: 't1',
    target: 'notes',
    template: { title: 'Weekly' },
    rrule: 'FREQ=DAILY',
    startDate: '2026-11-01',
    time: '09:00',
    timezone: 'UTC',
    calendarId: null,
    status: 'active',
    occurrences: 0,
    maxOccurrences: null,
    failures: 0,
    nextRunAt: new Date('2026-11-25T09:00:00Z'),
  } as unknown as RecordScheduleRow;
  let service: RecurrenceService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        RecurrenceService,
        { provide: RecurrenceRepository, useValue: repository },
        { provide: ScheduleTargets, useValue: targets },
        { provide: AccessService, useValue: access },
        { provide: AuditService, useValue: audit },
        { provide: UsersRepository, useValue: users },
        { provide: CalendarsService, useValue: calendars },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    })
      // The queue, tenancy and locks: unused by these rules.
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(RecurrenceService);
  });

  it("answers 404 for another's schedule, 409 for an ended one", async () => {
    repository.findOwn.mockResolvedValue(undefined);
    await expect(service.get(user, 's9')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    repository.findOwn.mockResolvedValue({ ...schedule, status: 'ended' });
    await expect(service.pause(user, 's1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('sets up nothing while an administrator acts as its owner', async () => {
    const acting = {
      ...user,
      impersonator: { id: 'a1', email: 'admin@example.com' },
    } as RequestPrincipal;
    const refused = { response: { code: 'not_while_impersonating' } };
    await expect(service.create(acting, {} as never)).rejects.toMatchObject(
      refused,
    );
    await expect(service.update(acting, 's1', {})).rejects.toMatchObject(
      refused,
    );
    await expect(service.resume(acting, 's1')).rejects.toMatchObject(refused);
  });

  it('does nothing with a schedule another worker holds', async () => {
    repository.lock.mockResolvedValue(undefined);
    await expect(service.runDue('s1', now, system)).resolves.toBe('idle');
    expect(repository.lock).toHaveBeenCalledWith('s1', { skipLocked: true });
  });

  it('ends a schedule whose owner is gone', async () => {
    repository.lock.mockResolvedValue(schedule);
    repository.findClient.mockResolvedValue({ active: false });
    await expect(service.runDue('s1', now, system)).resolves.toBe('ended');
    expect(repository.update).toHaveBeenCalledWith('s1', {
      status: 'ended',
      endReason: 'owner_inactive',
      nextRunAt: null,
    });
  });

  it('creates an occurrence once, then moves to the next', async () => {
    const create = vi.fn();
    repository.lock.mockResolvedValue(schedule);
    repository.findClient.mockResolvedValue({ active: true, name: 'c' });
    access.can.mockResolvedValue(true);
    access.forbiddenFields.mockResolvedValue([]);
    targets.find.mockReturnValue({
      subject: 'Note',
      schema: { safeParse: (data: unknown) => ({ success: true, data }) },
      create,
    });
    repository.insertRun.mockResolvedValue(false);
    await expect(service.runDue('s1', now, system)).resolves.toBe('created');
    // Already made by an earlier try: not made again, the schedule moves on.
    expect(create).not.toHaveBeenCalled();
    expect(repository.update).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ occurrences: 1, lastStatus: 'created' }),
    );
  });

  /** The stubs for an occurrence that is created. */
  const creating = (row: RecordScheduleRow) => {
    repository.lock.mockResolvedValue(row);
    repository.findClient.mockResolvedValue({ active: true, name: 'c' });
    access.can.mockResolvedValue(true);
    access.forbiddenFields.mockResolvedValue([]);
    targets.find.mockReturnValue({
      subject: 'Note',
      schema: { safeParse: (data: unknown) => ({ success: true, data }) },
      create: vi.fn(),
    });
    repository.insertRun.mockResolvedValue(true);
  };

  it('ends a rule without COUNT at its 1000th record', async () => {
    creating({ ...schedule, occurrences: 999 });
    await expect(service.runDue('s1', now, system)).resolves.toBe('created');
    expect(repository.update).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        occurrences: 1000,
        nextRunAt: null,
        status: 'ended',
        endReason: 'completed',
      }),
    );
  });

  it('ends a schedule whose calendar lost its working time, not the pass', async () => {
    creating({ ...schedule, calendarId: 'cal-1' });
    // The occurrence was due; the calendar changed since: no working time left.
    calendars.row.mockResolvedValue({});
    calendars.addWorkingMinutes.mockImplementation(() => {
      throw new BadRequestException({ code: 'calendar_has_no_working_time' });
    });
    await expect(service.runDue('s1', now, system)).resolves.toBe('created');
    expect(repository.update).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ status: 'ended', nextRunAt: null }),
    );
  });
});
