import { personalDataSection } from '../../../test/personal-data.js';
import { InvitationsPersonalData } from './invitations.personal-data.js';
import { InvitationsRepository } from './invitations.repository.js';
import { invitations } from './invitations.tables.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-personal-invitations-${process.pid}-${Date.now()}`,
  });
});

/** The `invitations` section (invitations.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection(
  'invitations',
  [InvitationsPersonalData, InvitationsRepository],
  {
    seed: async (c) => {
      const { editor, other } = c.team;
      const acceptedAt = new Date();
      await c.inTenant(() =>
        c.db.insert(invitations).values([
          {
            email: editor.email,
            name: 'A',
            invitedBy: c.b.key,
            acceptedAt,
            acceptedBy: c.a.id,
          },
          {
            email: other.email,
            name: 'B',
            invitedBy: c.a.key,
            acceptedAt,
            acceptedBy: c.b.id,
          },
          // One more to A's address, not accepted, and one to somebody new.
          { email: editor.email, name: 'A again', invitedBy: c.b.key },
          { email: 'new@acme.dev', name: 'New', invitedBy: c.a.key },
        ]),
      );
    },
    exported: async (c) => {
      expect(
        (await c.exported(c.a.id, 'invitations')).map((r) => [r.email, r.name]),
      ).toEqual([
        [c.team.editor.email, 'A'],
        [c.team.editor.email, 'A again'],
      ]);
    },
    erased: async (c) => {
      const rows = await c.inTenant(() =>
        c.db.select().from(invitations).orderBy(invitations.id),
      );
      expect(rows.map((r) => [r.acceptedBy, r.email, r.name])).toEqual([
        [c.a.id, null, null],
        [c.b.id, c.team.other.email, 'B'],
        [null, 'new@acme.dev', 'New'],
      ]);
    },
  },
);
