import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { PgDialect, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { at } from '../../core/database/columns.js';
import { tenantItems } from '../../../test/fixtures/tenant-items.tables.js';
import type { Principal } from '../auth/principal.js';
import {
  inMyUnits,
  inUnitsILeadAndBelow,
} from '../organization/unit-conditions.js';
import {
  AccessService,
  abilityOf,
  caslCondition,
  parseInvalidation,
  sqlCondition,
} from './access.service.js';
import { regrant } from './members.service.js';
import { PermissionCatalog } from './permission-catalog.js';
import { ALL, definePermissions, NO_UNITS } from './permissions.js';

const dialect = new PgDialect();
const render = (condition: ReturnType<typeof sqlCondition>) =>
  dialect.sqlToQuery(condition);
const name = (values: readonly string[]) => ({
  field: 'name',
  column: tenantItems.name,
  values,
});

describe('the two forms of a condition', () => {
  it('CASL: each field must hold one of its values; a field twice holds the values in both', () => {
    expect(caslCondition([name(['a', 'b']), name(['b', 'c'])])).toEqual({
      name: { $in: ['b'] },
    });
    expect(caslCondition([name([])])).toEqual({ name: { $in: [] } });
  });

  it('SQL: eq for one value, inArray for several, false for none, and all of them together', () => {
    expect(render(sqlCondition([name(['a'])])).sql).toBe(
      '"test_tenant_items"."name" = $1',
    );
    expect(render(sqlCondition([name(['a', 'b'])])).sql).toBe(
      '"test_tenant_items"."name" in ($1, $2)',
    );
    expect(render(sqlCondition([name([])])).sql).toBe('false');
    expect(render(sqlCondition([name(['a']), name(['b'])])).sql).toBe(
      '(("test_tenant_items"."name" = $1) and ("test_tenant_items"."name" = $2))',
    );
    expect(render(sqlCondition([])).sql).toBe(render(sql`true`).sql);
  });
});

describe('abilityOf', () => {
  const catalog = PermissionCatalog.of(
    definePermissions({
      subjects: {
        Note: { actions: { read: [], update: [] }, fields: { body: {} } },
      },
    }),
  );
  const user = { kind: 'user', id: 'u1' } as Principal;

  it('grants everything to all.manage, and fields: [] none of the declared fields', () => {
    expect(
      abilityOf(catalog, user, [ALL], NO_UNITS).can('update', 'Note'),
    ).toBe(true);
    const ability = abilityOf(
      catalog,
      user,
      [{ subject: 'Note', action: 'read', conditions: [], fields: [] }],
      NO_UNITS,
    );
    expect(ability.can('read', 'Note')).toBe(true);
    expect(ability.can('read', 'Note', 'body')).toBe(false);
    expect(ability.can('update', 'Note')).toBe(false);
  });
});

describe('can() on a soft-deletable subject', () => {
  const docs = pgTable('docs', { id: uuid('id'), removedAt: at('removed_at') });
  const catalog = PermissionCatalog.of(
    definePermissions({
      subjects: {
        Doc: {
          actions: { update: [], restore: [] },
          deletedAt: docs.removedAt,
        },
      },
    }),
  );
  const access = new AccessService(
    ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
      typeof AccessService
    >),
  ) as unknown as {
    decide(
      ability: ReturnType<typeof abilityOf>,
      action: string,
      subject: string,
      record: object,
    ): boolean;
  };
  const ability = abilityOf(
    catalog,
    { kind: 'user', id: 'u1' } as Principal,
    [ALL],
    NO_UNITS,
  );

  it('reads the declared column, whatever its property is called', () => {
    const removed = { id: 'd1', removedAt: new Date() };
    expect(access.decide(ability, 'update', 'Doc', removed)).toBe(false);
    expect(access.decide(ability, 'restore', 'Doc', removed)).toBe(true);
    expect(
      access.decide(ability, 'update', 'Doc', { id: 'd2', removedAt: null }),
    ).toBe(true);
  });
});

describe('unitsFor()', () => {
  const notes = pgTable('notes', {
    unitId: uuid('unit_id'),
    status: text('status'),
  });
  const catalog = PermissionCatalog.of(
    definePermissions({
      subjects: {
        Note: {
          actions: { create: ['mine', 'led', 'draft'] },
          conditions: {
            mine: inMyUnits(notes.unitId),
            led: inUnitsILeadAndBelow(notes.unitId),
            draft: { where: () => [[notes.status, 'draft']] },
          },
        },
      },
    }),
  );
  const user = { kind: 'user', id: 'u1' } as Principal;

  /** Of someone in `a` and `b` who leads `c`, with a create permission for each list of conditions. */
  const units = (...permissions: string[][]) => {
    const access = new AccessService(
      ...([{}, catalog, {}, {}, {}] as unknown as ConstructorParameters<
        typeof AccessService
      >),
    );
    const ability = abilityOf(
      catalog,
      user,
      permissions.map((keys) => ({
        subject: 'Note',
        action: 'create',
        conditions: keys.map((key) => ({ key })),
      })),
      { ...NO_UNITS, directUnitIds: ['a', 'b'], ledUnitIdsAndBelow: ['c'] },
    );
    Object.assign(access, { load: () => Promise.resolve({ ability }) });
    return access.unitsFor(user, 'create', 'Note');
  };

  it('adds up the units of every permission, whatever else one asks of the record', async () => {
    const both = await units(['mine', 'draft'], ['led']);
    expect(both?.sort()).toEqual(['a', 'b', 'c']);
    expect(await units()).toEqual([]);
  });

  it('is any unit as soon as one permission asks for none', async () => {
    expect(await units(['mine'], ['draft'])).toBeUndefined();
  });
});

describe('regrant', () => {
  const later = new Date(Date.now() + 3_600_000);

  it('keeps an unchanged grant out of the roles to check, its end with it', () => {
    const current = new Map<string, Date | null>([
      ['a', null],
      ['b', later],
    ]);
    expect(regrant(current, ['a', 'b'])).toEqual({
      changed: [],
      expiries: { b: later.toISOString() },
    });
  });

  it('checks the roles given, taken away and whose end moves', () => {
    const current = new Map<string, Date | null>([
      ['a', null],
      ['b', later],
    ]);
    const moved = new Date(later.getTime() + 1000).toISOString();
    expect(regrant(current, ['b', 'c'], { b: moved }).changed.sort()).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('refuses an end of a role not given, or one already past', () => {
    expect(() => regrant(new Map(), ['a'], { b: later.toISOString() })).toThrow(
      /isn't in roleIds/,
    );
    expect(() =>
      regrant(new Map(), ['a'], { a: new Date(0).toISOString() }),
    ).toThrow(/already have ended/);
  });
});

describe('the ability cache', () => {
  type Entry = { loaded: { version: string }; until: number };
  const service = () => {
    const redis = {
      options: {},
      publish: vi.fn().mockResolvedValue(1),
    };
    const events = { emit: vi.fn() };
    const access = new AccessService(
      ...([{}, {}, redis, {}, events] as unknown as ConstructorParameters<
        typeof AccessService
      >),
    );
    const internals = access as unknown as {
      cache: Map<string, Entry>;
      generation(tenant: string): string;
      makeRoom(): void;
      invalidate(tenantId: string | null): void;
    };
    return { access: internals, redis, events };
  };

  it('keeps at most MAX_ENTRIES: the expired go first, then the oldest', () => {
    const { access } = service();
    const live = Date.now() + 60_000;
    for (let i = 0; i < AccessService.MAX_ENTRIES; i++) {
      access.cache.set(`k${i}`, {
        loaded: { version: access.generation('k') },
        until: i === 5 ? 0 : live,
      });
    }
    access.makeRoom();
    expect(access.cache.size).toBe(AccessService.MAX_ENTRIES - 1);
    expect(access.cache.has('k5')).toBe(false);
    expect(access.cache.has('k0')).toBe(true);
    access.cache.set('k5', {
      loaded: { version: access.generation('k') },
      until: live,
    });
    access.makeRoom();
    expect(access.cache.size).toBe(AccessService.MAX_ENTRIES - 1);
    expect(access.cache.has('k0')).toBe(false);
  });

  it("an invalidation of one tenant keeps another's abilities, and names the tenant to the other instances", () => {
    const { access, redis, events } = service();
    const live = Date.now() + 60_000;
    for (const key of ['a:user:1', 'a:client:2', 'b:user:1']) {
      access.cache.set(key, {
        loaded: { version: access.generation(key[0]!) },
        until: live,
      });
    }
    const [beforeA, beforeB] = [access.generation('a'), access.generation('b')];
    access.invalidate('a');
    expect([...access.cache.keys()]).toEqual(['b:user:1']);
    // A load of tenant a under way when it changed is not cached; b's still is.
    expect(access.generation('a')).not.toBe(beforeA);
    expect(access.generation('b')).toBe(beforeB);
    expect(JSON.parse(redis.publish.mock.calls[0]![1] as string)).toEqual({
      from: expect.any(String),
      tenantId: 'a',
    });
    expect(events.emit).toHaveBeenCalledWith(expect.any(String), {
      tenantId: 'a',
    });
    access.invalidate(null);
    expect(access.cache.size).toBe(0);
    expect(access.generation('b')).not.toBe(beforeB);
  });

  it('logs an invalidation Redis did not take: the other instances keep theirs a while', async () => {
    const { access, redis } = service();
    const warn = vi.spyOn(Logger.prototype, 'warn').mockReturnValue();
    redis.publish.mockRejectedValueOnce(new Error('down'));
    access.invalidate('a');
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        'An abilities invalidation was not published',
        { tenantId: 'a', error: 'down' },
      ),
    );
    warn.mockRestore();
  });

  it("reads an invalidation of the release before (its instance id alone) as every tenant's", () => {
    expect(parseInvalidation('some-instance')).toEqual({
      from: 'some-instance',
      tenantId: null,
    });
    expect(parseInvalidation('{"from":"x","tenantId":"a"}')).toEqual({
      from: 'x',
      tenantId: 'a',
    });
  });
});
