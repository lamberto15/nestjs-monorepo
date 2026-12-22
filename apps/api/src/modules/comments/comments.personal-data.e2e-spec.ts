import { eq } from 'drizzle-orm';
import { legalHolds } from '../../iam/holds/holds.tables.js';
import { accountDeletions } from '../../iam/personal-data/personal-data.tables.js';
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

/** Two records with the same comments: one free, one under a legal hold. */
const free = uuid();
const held = uuid();
let holdId: string;

const said = (c: SectionContext, recordId: string) =>
  c.inTenant(async () =>
    (await c.db.select().from(comments).where(eq(comments.recordId, recordId)))
      .map((r) => [r.author, r.body, r.mentions])
      .sort((x, y) => String(x).localeCompare(String(y))),
  );

/** The `comments` section (comments.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection('comments', [CommentsPersonalData, CommentsRepository], {
  seed: async (c) => {
    await c.inTenant(() =>
      c.db.insert(comments).values(
        [free, held].flatMap((recordId) => [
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
          },
        ]),
      ),
    );
    const [hold] = await c.inTenant(() =>
      c.db
        .insert(legalHolds)
        .values({
          subject: 'TestItem',
          recordId: held,
          reason: 'Case 12',
          placedBy: c.b.key,
        })
        .returning(),
    );
    holdId = hold!.id;
    // The nightly job claims the request before the sections erase.
    const now = new Date();
    await c.inNone(() =>
      c.db
        .insert(accountDeletions)
        .values({ userId: c.a.id, scheduledFor: now, startedAt: now }),
    );
  },
  exported: async (c) => {
    expect((await c.exported(c.a.id, 'comments')).map((r) => r.body)).toEqual([
      'mine',
      'mine',
    ]);
  },
  erased: async (c) => {
    expect(await said(c, free)).toEqual([
      ['anonymous', '[deleted]', []],
      [c.b.key, 'hello @[deleted]', []],
    ]);
    // Under a legal hold, as they are; the person's own go once it is released.
    expect(await said(c, held)).toHaveLength(2);
    expect(await said(c, held)).toEqual(
      expect.arrayContaining([
        [c.a.key, 'mine', []],
        [c.b.key, `hello @${c.a.key}`, [c.a.key]],
      ]),
    );
    const released = await c.app.inject({
      method: 'POST',
      url: `/v1/legal-holds/${holdId}/release`,
      headers: c.team.admin.headers,
      payload: {},
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(await said(c, held)).toContainEqual(['anonymous', '[deleted]', []]);
  },
});
