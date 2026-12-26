import type { NestNodeApplication } from '@nestjs/platform-node';
import { inArray } from 'drizzle-orm';
import { bootModules } from '../../../test/boot.js';
import { personalDataSection } from '../../../test/personal-data.js';
import {
  recordsTenant,
  testItemModules,
  unitWithLead,
} from '../../../test/records.js';
import { QueuesModule } from '../../core/queues/queues.module.js';
import { auditLog } from '../audit/audit.tables.js';
import { PersonalDataModule } from './personal-data.module.js';
import { AUDIT_PAGE } from './personal-data.repository.js';
import {
  type PersonalDataBatch,
  PersonalDataService,
} from './personal-data.service.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-personal-sections-${process.pid}-${Date.now()}`,
  });
});

/**
 * The sections of this module's own (personal-data.sections.ts). A module's
 * section is tested beside it (`<name>.personal-data.e2e-spec.ts`, with
 * test/personal-data.ts).
 */
describe('personal data: the roles and units sections (e2e)', () => {
  let app: NestNodeApplication;
  let team: Awaited<ReturnType<typeof recordsTenant>>;

  beforeAll(async () => {
    app = await bootModules(
      ...testItemModules(),
      QueuesModule,
      PersonalDataModule,
    );
    team = await recordsTenant(app);
  });
  afterAll(() => app?.close());

  async function exported(userId: string, section: string) {
    const batches: PersonalDataBatch[] = [];
    await app.get(PersonalDataService).export(userId, async (batch) => {
      batches.push(batch);
    });
    return batches
      .filter((batch) => batch.section === section)
      .flatMap((batch) => batch.rows);
  }

  it('shows the roles and organizational units of the person', async () => {
    const { unitId, worker, lead } = await unitWithLead(app, team);
    expect((await exported(team.editor.id, 'roles')).map((r) => r.key)).toEqual(
      ['editor'],
    );
    expect(await exported(team.nobody.id, 'roles')).toEqual([]);
    expect(
      (await exported(worker.id, 'organizational-units')).map((r) => [
        r.id,
        r.role,
      ]),
    ).toEqual([[unitId, 'member']]);
    expect(
      (await exported(lead.id, 'organizational-units')).map((r) => r.role),
    ).toEqual(['lead']);
    expect(await exported(team.nobody.id, 'organizational-units')).toEqual([]);
  });
});

/** What entries of others say with A's address, and what they say after its deletion. */
const mentions = (a: string) => [
  { said: { email: a }, says: { email: 'Deleted user' } },
  {
    said: { users: [`x-${a}`, a.toUpperCase()] },
    says: { users: [`x-${a}`, 'Deleted user'] },
  },
  {
    said: { reason: `Asked by\n${a}.`, other: `${a}.example.com` },
    says: {
      reason: 'Asked by\nDeleted user.',
      other: `${a}.example.com`,
    },
  },
];

personalDataSection('audit', [], {
  seed: async (c) => {
    const a = c.team.editor.email;
    const b = { actor: c.b.key, actorLabel: c.team.other.email };
    const [first, ...rest] = mentions(a).map(({ said }) => ({
      ...b,
      action: 'test.about-a',
      details: said,
    }));
    await c.inTenant(async () => {
      await c.db
        .insert(auditLog)
        .values([
          { actor: c.a.key, actorLabel: a, action: 'test.by-a' },
          first!,
        ]);
      // The rest are past the entries one statement of the erasure reads.
      await c.db.insert(auditLog).values(
        Array.from({ length: AUDIT_PAGE }, () => ({
          ...b,
          action: 'test.other',
        })),
      );
      await c.db.insert(auditLog).values(rest);
    });
    // A failed sign-in: nobody's, labelled with the address typed.
    await c.inNone(() =>
      c.db.insert(auditLog).values({
        actor: 'anonymous',
        actorLabel: a,
        action: 'test.about-a',
      }),
    );
  },
  exported: async (c) => {
    expect((await c.exported(c.a.id, 'audit')).map((r) => r.action)).toEqual([
      'test.by-a',
    ]);
  },
  erased: async (c) => {
    const entries = () =>
      c.db
        .select({
          actor: auditLog.actor,
          label: auditLog.actorLabel,
          details: auditLog.details,
        })
        .from(auditLog)
        .where(inArray(auditLog.action, ['test.by-a', 'test.about-a']))
        .orderBy(auditLog.id);
    expect(await c.inTenant(entries)).toEqual([
      { actor: c.a.key, label: 'Deleted user', details: null },
      ...mentions(c.team.editor.email).map(({ says }) => ({
        actor: c.b.key,
        label: c.team.other.email,
        details: says,
      })),
    ]);
    expect(await c.inNone(entries)).toEqual([
      { actor: 'anonymous', label: 'Deleted user', details: null },
    ]);
  },
});
