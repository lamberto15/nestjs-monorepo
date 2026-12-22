import { eq } from 'drizzle-orm';
import { CommentsPersonalData } from './comments.personal-data.js';
import { CommentsRepository } from './comments.repository.js';
import { comments } from './comments.tables.js';
import {
  personalDataSection,
  type SectionContext,
  uuid,
} from '../../../test/personal-data.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-personal-comments-${process.pid}-${Date.now()}`,
  });
});

/** A comment of A's, and one of B's that mentions A and that A resolved. */
const both = (c: SectionContext, recordId: string) =>
  c.db.insert(comments).values([
    {
      subject: 'TestItem',
      recordId,
      author: c.a.key,
      body: 'mine',
      mentions: [],
    },
    {
      subject: 'TestItem',
      recordId,
      author: c.b.key,
      body: `hello @${c.a.key}`,
      mentions: [c.a.key],
      resolvedBy: c.a.key,
      resolvedAt: new Date(),
    },
  ]);
const said = async (c: SectionContext, recordId: string) =>
  (
    await c.db
      .select()
      .from(comments)
      .where(eq(comments.recordId, recordId))
      .orderBy(comments.id)
  ).map((r) => [r.author, r.body, r.mentions, r.resolvedBy]);
const erased = (c: SectionContext) => [
  ['anonymous', '[deleted]', [], null],
  [c.b.key, 'hello @[deleted]', [], 'anonymous'],
];
const free = uuid();

/** The `comments` section (comments.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection('comments', [CommentsPersonalData, CommentsRepository], {
  seed: async (c) => {
    await c.inTenant(() => both(c, free));
  },
  exported: async (c) => {
    const rows = await c.exported(c.a.id, 'comments');
    expect(rows.map((r) => r.body)).toEqual(['mine']);
  },
  erased: async (c) => {
    expect(await c.inTenant(() => said(c, free))).toEqual(erased(c));
  },
  held: async (c, recordId) => {
    await both(c, recordId);
    return { rows: () => said(c, recordId), erased: erased(c) };
  },
});
