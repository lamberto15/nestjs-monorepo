import { AiPersonalData } from './ai.personal-data.js';
import { AiRepository } from './ai.repository.js';
import { AiActionsRepository } from './ai-actions.repository.js';
import { AiThreadsRepository } from './ai-threads.repository.js';
import { aiActions, aiMessages, aiRuns, aiThreads } from './ai.tables.js';
import { personalDataSection, uuid } from '../../../test/personal-data.js';

vi.hoisted(() => {
  Object.assign(process.env, {
    SCHEDULER: 'off',
    IDEMPOTENCY: 'optional',
    APP_ROLE: 'all',
    STORAGE_DRIVER: 'memory',
    DATA_ENCRYPTION_KEYS: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    REDIS_PREFIX: `test-personal-ai-${process.pid}-${Date.now()}`,
  });
});

/** The `ai` section (ai.personal-data.ts): what the person's export holds, and their deletion. */
personalDataSection(
  'ai',
  [AiPersonalData, AiRepository, AiThreadsRepository, AiActionsRepository],
  {
    seed: async (c) => {
      const base = {
        source: 'test-items',
        subject: 'TestItem',
        recordId: uuid(),
        task: 'summary',
        promptVersion: '1',
        status: 'completed' as const,
      };
      const expiresAt = new Date(Date.now() + 900_000);
      await c.inTenant(async () => {
        await c.db.insert(aiRuns).values([
          { ...base, requestedBy: c.a.key },
          { ...base, recordId: uuid(), requestedBy: c.b.key },
        ]);
        const [threadA, threadB] = await c.db
          .insert(aiThreads)
          .values([
            { ownerKey: c.a.key, title: 'A chat' },
            { ownerKey: c.b.key, title: 'B chat' },
          ])
          .returning();
        await c.db.insert(aiMessages).values([
          {
            threadId: threadA!.id,
            role: 'user',
            parts: [{ type: 'text', text: 'Hello from A' }],
          },
          {
            threadId: threadB!.id,
            role: 'user',
            parts: [{ type: 'text', text: 'Hello from B' }],
          },
        ]);
        await c.db.insert(aiActions).values([
          {
            ownerKey: c.a.key,
            action: 'settings.update',
            summary: 'Update A',
            payload: { key: 'ai.enabled', value: true },
            expiresAt,
          },
          {
            ownerKey: c.b.key,
            action: 'settings.update',
            summary: 'Update B',
            payload: { key: 'ai.enabled', value: false },
            expiresAt,
          },
        ]);
      });
    },
    exported: async (c) => {
      const rows = await c.exported(c.a.id, 'ai');
      expect(rows.map((r) => r.kind)).toEqual([
        'run',
        'thread',
        'message',
        'action',
      ]);
    },
    erased: async (c) => {
      const rows = await c.inTenant(() => c.db.select().from(aiRuns));
      expect(
        rows
          .map((r) => r.requestedBy)
          .sort((x, y) => String(x).localeCompare(String(y))),
      ).toEqual(
        ['anonymized', c.b.key].sort((x, y) =>
          String(x).localeCompare(String(y)),
        ),
      );
      const threads = await c.inTenant(() => c.db.select().from(aiThreads));
      expect(threads.map((r) => r.ownerKey)).toEqual([c.b.key]);
      const messages = await c.inTenant(() => c.db.select().from(aiMessages));
      expect(messages).toHaveLength(1);
      expect(messages[0]!.threadId).toBe(threads[0]!.id);
      const actions = await c.inTenant(() => c.db.select().from(aiActions));
      expect(actions.map((r) => r.ownerKey)).toEqual([c.b.key]);
    },
  },
);
