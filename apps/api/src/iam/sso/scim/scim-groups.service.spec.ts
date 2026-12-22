import { Test } from '@nestjs/testing';
import { TransactionHost } from '@nestjs-cls/transactional';
import { httpConfig } from '../../../core/http/http.config.js';
import { AccessService } from '../../access/access.service.js';
import { AuditService } from '../../audit/audit.service.js';
import type { ClientPrincipal } from '../../auth/principal.js';
import { ScimGroupsRepository } from './scim-groups.repository.js';
import { ScimGroupsService } from './scim-groups.service.js';
import { ScimUsersService } from './scim-users.service.js';

const uuid = (n: number) =>
  `abcdef00-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GROUP = uuid(0);
const [ADA, BOB, CYD, DEE] = [uuid(1), uuid(2), uuid(3), uuid(4)];
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const at = { createdAt: new Date(0), updatedAt: new Date(0) };

/** ScimGroupsService's list, and its PATCH of a group's members, on a stubbed repository: no database. */
describe('ScimGroupsService', () => {
  const repository = {
    list: vi.fn(),
    count: vi.fn(),
    lock: vi.fn(),
    findById: vi.fn(),
    findByExternalId: vi.fn(),
    membersOf: vi.fn(),
    openMemberships: vi.fn(),
    endMemberships: vi.fn(),
    insertMemberships: vi.fn(),
    update: vi.fn(),
  };
  const audit = { record: vi.fn() };
  const actor = { kind: 'client', tenantId: 't1' } as ClientPrincipal;
  let service: ScimGroupsService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        ScimGroupsService,
        { provide: ScimGroupsRepository, useValue: repository },
        {
          provide: ScimUsersService,
          useValue: { provisioned: (ids: string[]) => Promise.resolve(ids) },
        },
        { provide: AuditService, useValue: audit },
        { provide: AccessService, useValue: { invalidate: vi.fn() } },
        { provide: httpConfig.KEY, useValue: { appUrl: 'https://app.test' } },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
      ],
    }).compile();
    service = moduleRef.get(ScimGroupsService);
  });

  /** What PATCHing a group of these members did to them, as its audit entry says. */
  const patch = async (members: string[], ...Operations: object[]) => {
    repository.findById.mockResolvedValue({
      unitId: GROUP,
      externalId: null,
      name: 'Sales',
      ...at,
    });
    repository.membersOf.mockResolvedValue(
      members.map((userId) => ({
        unitId: GROUP,
        userId,
        email: `${userId}@example.com`,
      })),
    );
    repository.openMemberships.mockResolvedValue(
      members.map((userId) => ({ id: `m-${userId}`, userId })),
    );
    await service.patch(actor, GROUP, { schemas: [PATCH], Operations });
    const [, entry] = audit.record.mock.lastCall as [
      unknown,
      { details: { members: { added: string[]; removed: string[] } } },
    ];
    return entry.details.members;
  };
  const named = (...ids: string[]) =>
    ids.map((value) => ({ $ref: null, value }));

  it('removes the members a value or a filter names, and nobody else', async () => {
    const remove = { op: 'Remove', path: 'members' };
    const removed = async (operation: object) =>
      (await patch([ADA, BOB, CYD], { ...remove, ...operation })).removed;
    // Microsoft Entra ID's, then with its "SCIM compliant" flag on.
    expect(await removed({ value: named(ADA, CYD) })).toEqual([ADA, CYD]);
    expect(await removed({ path: `members[value eq "${BOB}"]` })).toEqual([
      BOB,
    ]);
    // One, not in a list; an id is a uuid, in any case.
    expect(await removed({ value: { value: BOB.toUpperCase() } })).toEqual([
      BOB,
    ]);
    expect(
      await removed({
        path: `urn:ietf:params:scim:schemas:core:2.0:Group:members[value EQ "${ADA}" or value eq "${BOB}"]`,
      }),
    ).toEqual([ADA, BOB]);
    // Someone who isn't one, and an empty list: nobody.
    expect(await removed({ value: named(DEE) })).toEqual([]);
    expect(await removed({ value: [] })).toEqual([]);
    // Nobody named: everybody (RFC 7644 §3.5.2.2).
    expect(await removed({})).toEqual([ADA, BOB, CYD]);
    expect(await removed({ value: null })).toEqual([ADA, BOB, CYD]);
  });

  it('applies the operations in their order, with a path or without', async () => {
    const add = { op: 'Add', path: 'members', value: named(BOB, CYD) };
    const remove = { op: 'Remove', path: 'members', value: named(BOB) };
    expect(await patch([ADA, BOB], add, remove)).toEqual({
      added: [CYD],
      removed: [BOB],
    });
    expect(await patch([ADA, BOB], remove, add)).toEqual({
      added: [CYD],
      removed: [],
    });
    expect(
      await patch(
        [ADA, BOB],
        { op: 'remove', path: 'members' },
        { op: 'add', value: { displayName: 'Sales EU', members: named(BOB) } },
        { op: 'replace', path: 'externalId', value: 'ext-1' },
        { op: 'add', value: { members: named(CYD) } },
      ),
    ).toEqual({ added: [CYD], removed: [ADA] });
    expect(repository.update).toHaveBeenLastCalledWith(GROUP, {
      name: 'Sales EU',
      externalId: 'ext-1',
    });
    expect(
      await patch([ADA], { op: 'Replace', path: 'members', value: named(BOB) }),
    ).toEqual({ added: [BOB], removed: [ADA] });
  });

  it('refuses a list whose groups hold too many members together, unless it leaves them out', async () => {
    const group = { externalId: null, name: 'Sales', ...at };
    repository.list.mockResolvedValue([{ unitId: GROUP, ...group }]);
    repository.count.mockResolvedValue(1);
    // As many as are asked for: more than one answer may hold.
    repository.membersOf.mockImplementation(
      async (_: string[], limit: number) =>
        Array.from({ length: limit }, () => ({
          unitId: GROUP,
          userId: ADA,
          email: 'ada@example.com',
        })),
    );
    await expect(service.list({})).rejects.toMatchObject({
      status: 400,
      response: { scimType: 'tooMany' },
    });
    const { Resources } = await service.list({ excludedAttributes: 'members' });
    expect(Resources).toEqual([
      expect.not.objectContaining({ members: expect.anything() }),
    ]);
  });

  it('removes and adds thousands at once', async () => {
    const people = Array.from({ length: 10_000 }, (_, n) => uuid(n + 1));
    const [there, joining] = [people.slice(0, 8_000), people.slice(8_000)];
    const leaving = there.slice(1_000, 3_000);
    const { added, removed } = await patch(
      there,
      { op: 'Remove', path: 'members', value: named(...leaving) },
      { op: 'Add', path: 'members', value: named(...joining) },
    );
    expect([added.length, removed.length]).toEqual([2_000, 2_000]);
    expect(added.join() === joining.join()).toBe(true);
    expect(removed.join() === leaving.join()).toBe(true);
  });

  it('checks the keys inside a value with no path as the paths they become', async () => {
    const deep = 'x.'.repeat(20) + 'x';
    await expect(
      patch([ADA], { op: 'add', value: { meta: { [deep]: 1 } } }),
    ).rejects.toMatchObject({ response: { scimType: 'invalidPath' } });
  });

  it('refuses what it can’t do to members rather than ignore it', async () => {
    for (const operation of [
      { op: 'Remove', path: 'members', value: ADA },
      { op: 'Remove', path: 'members', value: [ADA] },
      { op: 'Remove', path: 'members', value: [{ $ref: null }] },
      { op: 'Remove', path: 'members[display eq "ada@example.com"]' },
      { op: 'Remove', path: 'members.value' },
      { op: 'Replace', path: 'members' },
      { op: 'Replace', path: `members[value eq "${ADA}"].value`, value: BOB },
      { op: 'Add', value: { members: BOB } },
    ]) {
      await expect(patch([ADA], operation)).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(repository.endMemberships).not.toHaveBeenCalled();
    expect(repository.insertMemberships).not.toHaveBeenCalled();
  });
});
