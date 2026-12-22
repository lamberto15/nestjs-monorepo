import { Writable } from 'node:stream';
import { AiService as Models, AiTools } from '@nestjs/ai';
import { NotFoundException } from '@nestjs/common';
import { TransactionHost } from '@nestjs-cls/transactional';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { ClsServiceManager } from 'nestjs-cls';
import { TENANT_SCOPE, tenantScope } from '../../core/tenancy/tenant-scope.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { QuotasService } from '../quotas/quotas.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { aiConfig } from './ai.config.js';
import { AiRepository } from './ai.repository.js';
import { AiActionsRepository } from './ai-actions.repository.js';
import { AiThreadsRepository } from './ai-threads.repository.js';
import {
  AI,
  AI_ERRORS,
  AiService,
  billableTokens,
  estimateRequest,
  estimateStep,
  threadContextStart,
} from './ai.service.js';

/** AiService's rules on a stubbed repository: no database, no model. */
describe('AiService', () => {
  const repository = { findById: vi.fn(), updateIn: vi.fn() };
  const audit = { record: vi.fn() };
  const realtime = { toPrincipal: vi.fn() };
  const queue = { getJob: vi.fn() };
  const tenantId = '0190f0a0-0000-7000-8000-000000000001';
  const user = { kind: 'user', id: 'user-1', tenantId } as UserPrincipal;
  const models = { streamText: vi.fn() };
  const run = {
    id: 'run-1',
    source: 'notes',
    subject: 'Note',
    recordId: 'r1',
    task: 'summarize',
    requestedBy: 'user:user-1',
    status: 'completed',
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  let service: AiService;

  beforeEach(async () => {
    vi.resetAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [
        AiService,
        { provide: AiRepository, useValue: repository },
        { provide: AiThreadsRepository, useValue: {} },
        { provide: AiActionsRepository, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: Realtime, useValue: realtime },
        { provide: getQueueToken(AI), useValue: queue },
        {
          provide: TransactionHost,
          useValue: { withTransaction: (work: () => unknown) => work() },
        },
        { provide: Models, useValue: models },
        { provide: AiTools, useValue: { tools: new Map() } },
        { provide: SettingsService, useValue: { get: async () => true } },
        { provide: QuotasService, useValue: { limitOf: async () => null } },
        {
          provide: aiConfig.KEY,
          useValue: { provider: 'anthropic', model: 'm', maxOutputTokens: 100 },
        },
      ],
    })
      // The sources, records and Redis: unused here.
      .useMocker(() => ({}))
      .compile();
    service = moduleRef.get(AiService);
  });

  it("answers 404 for someone else's run", async () => {
    repository.findById.mockResolvedValue({
      ...run,
      requestedBy: 'user:other',
    });
    await expect(service.status(user, 'run-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('shows a completed run as running until its job has finished', async () => {
    repository.findById.mockResolvedValue(run);
    queue.getJob.mockResolvedValue({ finishedOn: undefined });
    await expect(service.status(user, 'run-1')).resolves.toMatchObject({
      status: 'running',
    });
  });

  it('runs only an open run', async () => {
    repository.updateIn.mockResolvedValue(undefined);
    await expect(
      service.run({ id: 'run-1', principal: user, tenantId: 't1' }, user),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(repository.updateIn).toHaveBeenCalledWith(
      'run-1',
      ['queued', 'running'],
      { status: 'running' },
    );
  });

  it('fails an open run once: audited and told, then nothing', async () => {
    repository.updateIn.mockResolvedValueOnce(run);
    const job = { id: 'run-1', principal: user, tenantId: 't1' };
    await service.fail(job, AI_ERRORS.rejected);
    expect(audit.record).toHaveBeenCalledWith(
      user,
      expect.objectContaining({ action: 'ai.failed' }),
    );
    expect(realtime.toPrincipal).toHaveBeenCalledTimes(1);

    repository.updateIn.mockResolvedValueOnce(undefined);
    await service.fail(job, AI_ERRORS.rejected);
    expect(realtime.toPrincipal).toHaveBeenCalledTimes(1);
  });

  const chat = (response: Writable) => {
    const cls = ClsServiceManager.getClsService();
    return cls.run(async () => {
      cls.set(TENANT_SCOPE, tenantScope(tenantId));
      await service.chat(
        user,
        {
          messages: [
            { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] },
          ],
        } as never,
        {},
        response as never,
      );
    });
  };

  it('asks the model nothing for a client that left before it was asked', async () => {
    await chat(new Writable().destroy());
    expect(models.streamText).not.toHaveBeenCalled();
  });

  it('ends a chat whose client left while its stream was back-pressured', async () => {
    const chunks = ['start', 'a', 'b', 'c'].map((delta) =>
      new TextEncoder().encode(
        `data: {"type":"text-delta","delta":"${delta}"}\n\n`,
      ),
    );
    models.streamText.mockReturnValue({
      toUIMessageStreamResponse: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => {
              const next = chunks.shift();
              if (next) controller.enqueue(next);
              else controller.close();
            },
          }),
        ),
      result: Promise.resolve({ steps: [] }),
      abort: vi.fn(),
    });
    // A client that stopped reading: nothing written is ever acknowledged.
    const response = Object.assign(
      new Writable({ highWaterMark: 1, write: () => undefined }),
      { setHeader: vi.fn(), writeHead: vi.fn(), flushHeaders: vi.fn() },
    );
    const write = response.write.bind(response);
    let writes = 0;
    response.write = ((chunk: Uint8Array) => {
      // Then it leaves, while the next chunk waits for a drain.
      if (++writes === 2) setImmediate(() => response.destroy());
      return write(chunk);
    }) as typeof response.write;

    await chat(response);
    expect(writes).toBe(2);
  });

  it('moves a long thread’s history start 20 messages at a time, not a pair a turn', () => {
    expect([0, 50, 51, 52, 70, 71, 90, 91].map(threadContextStart)).toEqual([
      0, 0, 20, 20, 20, 40, 40, 60,
    ]);
  });

  it('estimates a request by its text, and a file by its kind', () => {
    const file = (mediaType: string) => ({
      parts: [
        {
          type: 'file' as const,
          mediaType,
          // 300,000 bytes.
          url: `data:${mediaType};base64,${'A'.repeat(400_000)}`,
        },
      ],
    });
    const estimate = (mediaType: string) =>
      estimateRequest('x'.repeat(400), [file(mediaType)], false);
    expect(estimate('text/csv')).toEqual({
      inputTokens: 75_100,
      outputTokens: 0,
      cachedInputTokens: 100,
    });
    expect(estimate('application/pdf').inputTokens).toBe(12_100);
    expect(estimate('image/png').inputTokens).toBe(1700);
    // A thread that was just used: its history is still in the provider's cache.
    expect(
      estimateRequest('', [file('text/csv'), file('image/png')], true),
    ).toMatchObject({ inputTokens: 76_600, cachedInputTokens: 75_000 });
  });

  it('estimates a step cut short from the one before it and what the answer has', () => {
    const answer = [
      { type: 'step-start' },
      { type: 'tool-find', input: { q: 'x' }, output: 'y'.repeat(400) },
      { type: 'step-start' },
      { type: 'text', text: 'z'.repeat(80) },
    ] as Parameters<typeof estimateStep>[0];
    const before = {
      inputTokens: 1000,
      outputTokens: 50,
      cachedInputTokens: 900,
    };
    expect(estimateStep(answer, 1, before)).toEqual({
      inputTokens: 1150,
      outputTokens: 20,
      cachedInputTokens: 900,
    });
    // Nothing of it had come yet.
    expect(estimateStep(answer.slice(0, 2), 1, before).outputTokens).toBe(0);
  });

  it('weights prompt-cached input tokens at 0.1x in billableTokens()', () => {
    expect(
      billableTokens({
        inputTokens: 1000,
        cachedInputTokens: 900,
        outputTokens: 20,
      }),
    ).toBe(210);
    expect(
      billableTokens({
        inputTokens: 52_645,
        cachedInputTokens: 51_196,
        outputTokens: 738,
      }),
    ).toBe(7307);
    expect(
      billableTokens({
        inputTokens: 50,
        cachedInputTokens: 80,
        outputTokens: 10,
      }),
    ).toBe(15);
    expect(
      billableTokens({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }),
    ).toBe(0);
  });
});
