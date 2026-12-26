import { createHash } from 'node:crypto';
import { TransactionHost } from '@nestjs-cls/transactional';
import {
  AiModelError,
  AiOutputError,
  type AiSchema,
  AiService as Models,
  AiTools,
} from '@nestjs/ai';
import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NodeResponse } from '@nestjs/platform-node';
import { t } from '@nestjs/i18n';
import {
  APICallError,
  convertToModelMessages,
  getToolName,
  isToolUIPart,
  readUIMessageStream,
  type UIMessage,
} from 'ai';
import { type Queue, UnrecoverableError } from 'bullmq';
import type { Redis } from 'ioredis';
import type { DatabaseTransactions } from '../../core/database/database.js';
import { databaseErrorKind } from '../../core/database/database-errors.js';
import { REDIS } from '../../core/redis/redis.js';
import { type TenantEnvelope } from '../../core/tenancy/tenant-job.js';
import { requireTenantId } from '../../core/tenancy/tenant-scope.js';
import { AuditService } from '../../iam/audit/audit.service.js';
import {
  type Principal,
  principalKey,
  type RequestPrincipal,
} from '../../iam/auth/principal.js';
import { QuotasService } from '../quotas/quotas.service.js';
import { periodOf } from '../quotas/quota.js';
import { Records } from '../records/records.service.js';
import { Realtime } from '../realtime/realtime.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { aiConfig } from './ai.config.js';
import { AI_ASSISTANT_PROMPT } from './ai.assistant-prompt.js';
import { aiFailed, aiReady } from './ai.events.js';
import { aiEnabled } from './ai.models.js';
import { AI_TOKENS } from './ai.quota.js';
import {
  CHAT_FILES_MAX_BYTES,
  dataUrlBytes,
  type AiChatRequest,
  type AiMessageView,
  type AiRequest,
  type AiRunView,
  type AiThreadCreate,
  type AiThreadDetailView,
  type AiThreadListQuery,
  type AiThreadPageView,
  type AiThreadUpdate,
  type AiThreadView,
  type AiUsageView,
} from './ai.schemas.js';
import { AI_ENABLED } from './ai.settings.js';
import { AiSources } from './ai.source.js';
import { AiRepository } from './ai.repository.js';
import { AiActionsRepository } from './ai-actions.repository.js';
import {
  AiThreadsRepository,
  type ThreadCursor,
} from './ai-threads.repository.js';
import type {
  AiMessageRow,
  AiRunRow,
  AiRunStatus,
  AiThreadRow,
} from './ai.tables.js';
import { AI_TASKS, type AiTask } from './ai.tasks.js';

/** The queue of AI runs. */
export const AI = 'ai';

/** What a queued run carries: the run, who asked (checked again), and the tenant. */
export interface AiJob extends TenantEnvelope {
  readonly tenantId: string;
  id: string;
  principal: RequestPrincipal;
}

/** Why a run failed: the codes of `ai.errors` in the catalog. */
export const AI_ERRORS = {
  principalGone: 'principalGone',
  recordGone: 'recordGone',
  invalid: 'invalid',
  disabled: 'disabled',
  rejected: 'rejected',
  unavailable: 'unavailable',
} as const;
type AiError = (typeof AI_ERRORS)[keyof typeof AI_ERRORS];

/** How long a finished run's output stays in the queue's result, in seconds. */
export const OUTPUT_KEPT_SECONDS = 3600;

const OPEN: AiRunStatus[] = ['queued', 'running'];

/** A run that cannot succeed, for a reason people can act on: not retried. */
class AiFailure extends UnrecoverableError {
  constructor(readonly code: AiError) {
    super(code);
  }
}

/**
 * The AI helper: a record that imports `AiModule.forRecord()` takes it, a
 * queue worker asks the model for a structured answer (@nestjs/ai, validated
 * with Zod) about the record's fields as the requester may read them, and
 * the requester follows the run at GET /v1/ai/runs/{id} and hears `ai.ready`
 * over realtime. The row is the usage record (model id, prompt version,
 * tokens): it keeps no prompt and no output, which are the record's personal
 * data. The output lives in the job's result for an hour, readable by the
 * requester only. The tokens count against the tenant's daily quota
 * (AI_TOKENS).
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger('Ai');

  constructor(
    private readonly repository: AiRepository,
    private readonly threads: AiThreadsRepository,
    private readonly actions: AiActionsRepository,
    private readonly txHost: TransactionHost<DatabaseTransactions>,
    @InjectQueue(AI) private readonly queue: Queue<AiJob>,
    private readonly sources: AiSources,
    private readonly records: Records,
    private readonly models: Models,
    private readonly agentTools: AiTools,
    private readonly audit: AuditService,
    private readonly realtime: Realtime,
    private readonly settings: SettingsService,
    private readonly quotas: QuotasService,
    @Inject(aiConfig.KEY) private readonly config: ConfigType<typeof aiConfig>,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /**
   * Asks for a run: checked now (the helper on, the tenant opted in, the
   * record readable by the requester, the daily token quota), done by a
   * worker. 503 `ai_unavailable` without a key; 403 `ai_disabled` until the
   * tenant opts in; 429 `ai_quota_exceeded`; 409 `ai_pending` while the same
   * requester's run of the record and task is open.
   */
  async request(principal: RequestPrincipal, request: AiRequest, ip?: string) {
    const off = await this.offFor(principal);
    if (off === 'unavailable') {
      throw new ServiceUnavailableException({
        code: 'ai_unavailable',
        message: t('ai.unavailable'),
      });
    }
    if (off === 'disabled') {
      throw new ForbiddenException({
        code: 'ai_disabled',
        message: t('ai.disabled'),
      });
    }
    const record = this.sources.get(request.source);
    if (!record) {
      throw new NotFoundException(
        t('ai.unknownSource', { args: { source: request.source } }),
      );
    }
    // A 404 for a record the requester may not read.
    await this.records
      .of(record.subject)
      .store.findOne(request.recordId, { visibleTo: principal });
    const tenantId = requireTenantId('An AI run');
    if (principal.tenantId !== tenantId) {
      throw new Error("An AI run is done in its requester's tenant only.");
    }
    const task = AI_TASKS[request.task];
    await this.assertQuota();
    const pending = {
      source: request.source,
      recordId: request.recordId,
      task: task.name,
      requestedBy: principalKey(principal),
    };
    const row = await this.txHost
      .withTransaction(async () => {
        const row = await this.repository.insert({
          ...pending,
          subject: record.subject,
          promptVersion: task.version,
          status: 'queued',
        });
        await this.audit.record(principal, {
          action: 'ai.requested',
          targetType: 'ai_run',
          targetId: row.id,
          details: {
            source: request.source,
            subject: record.subject,
            recordId: request.recordId,
            task: task.name,
            promptVersion: task.version,
          },
          ip,
        });
        return row;
      })
      .catch(async (error: unknown) => {
        if (databaseErrorKind(error) !== 'unique_violation') throw error;
        const open = await this.repository.findOpen(pending, OPEN);
        throw new ConflictException({
          code: 'ai_pending',
          message: t('ai.pending'),
          id: open?.id,
        });
      });
    try {
      await this.queue.add(
        task.name,
        { id: row.id, principal, tenantId },
        {
          // The run's id: a job is queued once per run.
          jobId: row.id,
          attempts: this.config.attempts,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { age: OUTPUT_KEPT_SECONDS },
          removeOnFail: { age: OUTPUT_KEPT_SECONDS },
        },
      );
    } catch (error) {
      await this.fail(
        { id: row.id, principal, tenantId },
        AI_ERRORS.unavailable,
      );
      throw error;
    }
    return { id: row.id, status: 'queued' as const };
  }

  /** Current provider, configured model tiers, the chat's file limit, and the active tenant's daily token quota. */
  async usage(): Promise<AiUsageView> {
    const [used, limit] = await Promise.all([
      this.quotas.used(AI_TOKENS),
      this.quotas.limitOf(AI_TOKENS),
    ]);
    const { resetsAt } = periodOf(AI_TOKENS.period);
    return {
      provider: this.config.provider,
      models: {
        default: this.config.model,
        cheap: this.config.cheapModel,
      },
      maxFileBytes: CHAT_FILES_MAX_BYTES,
      quota: {
        key: AI_TOKENS.key,
        used,
        limit,
        resetsAt: resetsAt.toISOString(),
      },
    };
  }

  /** Lists the caller's persisted chat threads, most recently active first. */
  async listThreads(
    principal: Principal,
    query: AiThreadListQuery,
  ): Promise<AiThreadPageView> {
    const cursor = query.cursor ? decodeThreadCursor(query.cursor) : undefined;
    const rows = await this.threads.listThreads(
      principalKey(principal),
      cursor,
      query.limit,
    );
    const more = rows.length > query.limit;
    const items = rows.slice(0, query.limit);
    const last = items[items.length - 1];
    return {
      items: items.map(threadView),
      nextCursor: more && last ? encodeThreadCursor(last) : null,
    };
  }

  /** Creates a new persisted assistant conversation thread for the caller. */
  async createThread(
    principal: RequestPrincipal,
    input: AiThreadCreate,
  ): Promise<AiThreadView> {
    await this.assertChatAvailable(principal);
    const row = await this.threads.createThread(
      principalKey(principal),
      input.title ?? '',
    );
    return threadView(row);
  }

  /** Loads one of the caller's threads with its full message history. */
  async getThread(
    principal: Principal,
    id: string,
  ): Promise<AiThreadDetailView> {
    const thread = await this.threads.findThread(id, principalKey(principal));
    if (!thread) {
      throw new NotFoundException(t('ai.threadNotFound'));
    }
    const messages = await this.threads.listMessages(thread.id);
    return {
      ...threadView(thread),
      messages: messages.map(messageView),
    };
  }

  /** Renames one of the caller's threads. */
  async updateThread(
    principal: Principal,
    id: string,
    input: AiThreadUpdate,
  ): Promise<AiThreadView> {
    const updated = await this.threads.updateThread(
      id,
      principalKey(principal),
      { title: input.title },
    );
    if (!updated) {
      throw new NotFoundException(t('ai.threadNotFound'));
    }
    return threadView(updated);
  }

  /** Rewinds one of the caller's threads back to `messageId` (inclusive). */
  async rewindThread(
    principal: Principal,
    id: string,
    messageId: string,
    ip?: string,
  ): Promise<AiThreadDetailView> {
    const ownerKey = principalKey(principal);
    const thread = await this.threads.findThread(id, ownerKey);
    if (!thread) {
      throw new NotFoundException(t('ai.threadNotFound'));
    }
    const target = await this.threads.findMessage(thread.id, messageId);
    if (!target) {
      throw new NotFoundException(t('ai.messageNotFound'));
    }
    const removed = await this.txHost.withTransaction(async () => {
      const count = await this.threads.deleteMessagesAfter(
        thread.id,
        messageId,
      );
      await this.threads.updateThread(thread.id, ownerKey, {
        lastMessageAt: target.createdAt,
      });
      await this.audit.record(principal, {
        action: 'ai.threadRewound',
        targetType: 'ai_thread',
        targetId: thread.id,
        details: { messageId, removedCount: count },
        ip,
      });
      return count;
    });
    const updated =
      (await this.threads.findThread(thread.id, ownerKey)) ?? thread;
    const messages = await this.threads.listMessages(thread.id);
    this.logger.log('AI thread rewound', {
      threadId: thread.id,
      messageId,
      removed,
    });
    return {
      ...threadView(updated),
      messages: messages.map(messageView),
    };
  }

  /** Deletes one of the caller's threads and all its messages (cascades). */
  async deleteThread(
    principal: Principal,
    id: string,
    ip?: string,
  ): Promise<void> {
    const deleted = await this.txHost.withTransaction(async () => {
      const gone = await this.threads.deleteThread(id, principalKey(principal));
      if (!gone) return false;
      await this.audit.record(principal, {
        action: 'ai.threadDeleted',
        targetType: 'ai_thread',
        targetId: id,
        ip,
      });
      return true;
    });
    if (!deleted) {
      throw new NotFoundException(t('ai.threadNotFound'));
    }
  }

  /**
   * Streams a permission-aware assistant reply over SSE (AI SDK UI message
   * stream). Checked up front before any headers are sent: 503
   * `ai_unavailable` when no provider is configured, 403 `ai_disabled` until
   * the tenant opts in, 429 `ai_quota_exceeded` once daily tokens are spent.
   * When `threadId` is supplied, server-side history is loaded from Postgres
   * and the new turn is saved atomically before closing the stream; otherwise
   * the call runs statelessly. Audit logs record metadata only, never text.
   * However it ends, what the model used is counted and audited: the steps it
   * finished as the provider reported them, one cut short by an estimate.
   */
  async chat(
    principal: RequestPrincipal,
    request: AiChatRequest,
    httpRequest: unknown,
    response: NodeResponse,
    ip?: string,
  ): Promise<void> {
    await this.assertChatAvailable(principal);
    await this.assertQuota();

    const ownerKey = principalKey(principal);
    let thread: AiThreadRow | undefined;
    let incomingUserParts: UIMessage['parts'] | undefined;
    let uiMessages: Omit<UIMessage, 'id'>[];

    if (request.threadId) {
      thread = await this.threads.findThread(request.threadId, ownerKey);
      if (!thread) {
        throw new NotFoundException(t('ai.threadNotFound'));
      }
      const latestUser = [...request.messages]
        .reverse()
        .find((msg) => msg.role === 'user');
      if (!latestUser) {
        throw new BadRequestException({
          code: 'validation_failed',
          message: 'The request is invalid.',
        });
      }
      incomingUserParts = normalizeParts(latestUser);
      const history = await this.threads.listMessages(
        thread.id,
        threadContextStart(await this.threads.countMessages(thread.id)),
      );
      uiMessages = [
        ...history.map((msg) => ({ role: msg.role, parts: msg.parts })),
        { role: 'user' as const, parts: incomingUserParts },
      ];
    } else {
      uiMessages = request.messages.map((msg) => ({
        role: msg.role,
        parts: normalizeParts(msg),
      }));
    }

    const sent = stripReasoningForModel(
      await this.enrichActionOutcomes(ownerKey, uiMessages),
    );
    // An answer stopped while a tool ran keeps that call without a result, which no model takes.
    const modelMessages = await convertToModelMessages(sent, {
      ignoreIncompleteToolCalls: true,
    });
    const toolNames = [...this.agentTools.tools.keys()];
    // The client left meanwhile: `close` has fired already, so nothing would stop the model.
    if (response.destroyed) return;

    const tier = request.model ?? 'default';
    const spent = {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      steps: 0,
      model: tier === 'cheap' ? this.config.cheapModel : this.config.model,
    };
    // What the running step reads again: the request, then the step before it.
    let before = estimateRequest(
      [AI_ASSISTANT_PROMPT, ...this.agentTools.tools.values()],
      sent,
      !!thread && Date.now() - +thread.lastMessageAt < PROMPT_CACHE_MS,
    );

    const stream = this.models.streamText({
      model: tier,
      label: 'chat',
      instructions: AI_ASSISTANT_PROMPT,
      messages: modelMessages,
      ...(toolNames.length > 0 && { tools: toolNames }),
      caller: { request: httpRequest, user: principal },
      maxSteps: 6,
      maxOutputTokens: this.config.maxOutputTokens,
      onUsage: (event) => {
        spent.steps += 1;
        spent.model = event.model.modelId;
        spent.inputTokens += event.usage.inputTokens;
        spent.outputTokens += event.usage.outputTokens;
        spent.cachedInputTokens += event.usage.cachedInputTokens;
        before = event.usage;
      },
    });

    let gone = false;
    const recordTurn = async () => {
      const finished = await stream.result.then(
        () => true,
        () => false,
      );
      const assistantParts = await collectAssistantParts(stream);
      // The thread keeps a turn of which a step finished.
      const kept = finished || spent.steps > 0;
      const begun = assistantParts.filter(
        (p) => p.type === 'step-start',
      ).length;
      // One that failed before it answered anything was refused: it cost nothing.
      const estimated = !finished && (gone || begun > spent.steps);
      if (estimated) {
        const cut = estimateStep(assistantParts, spent.steps, before);
        spent.steps += 1;
        spent.inputTokens += cut.inputTokens;
        spent.outputTokens += cut.outputTokens;
        spent.cachedInputTokens += cut.cachedInputTokens;
      }
      if (spent.steps === 0) return;
      await this.spend(billableTokens(spent));
      if (thread && incomingUserParts && kept) {
        const { id, title } = thread;
        const rows = [
          {
            threadId: id,
            role: 'user' as const,
            parts: sanitizePartsForStorage(incomingUserParts),
            model: null,
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
          },
          ...(assistantParts.length > 0
            ? [
                {
                  threadId: id,
                  role: 'assistant' as const,
                  parts: assistantParts,
                  model: spent.model,
                  inputTokens: spent.inputTokens,
                  outputTokens: spent.outputTokens,
                  cachedInputTokens: spent.cachedInputTokens,
                },
              ]
            : []),
        ];
        const derivedTitle = title || deriveThreadTitle(incomingUserParts);
        await this.txHost
          .withTransaction(async () => {
            await this.threads.appendMessages(rows);
            await this.threads.updateThread(id, ownerKey, {
              lastMessageAt: new Date(),
              ...(derivedTitle !== title && { title: derivedTitle }),
            });
          })
          .catch((error: unknown) => {
            this.logger.warn('Failed to persist AI chat turn', {
              error: String(error),
            });
          });
      }
      const { model, ...tokens } = spent;
      // On its own: a thread deleted meanwhile takes the turn, not its entry.
      await this.audit
        .record(principal, {
          action: 'ai.chat',
          targetType: thread ? 'ai_thread' : 'ai_chat',
          targetId: thread?.id,
          details: {
            model,
            ...tokens,
            ...(estimated && { estimated }),
            toolsCalled: [
              ...new Set(assistantParts.filter(isToolUIPart).map(getToolName)),
            ],
          },
          ip,
        })
        .catch((error: unknown) => {
          this.logger.warn('Failed to audit AI chat turn', {
            error: String(error),
          });
        });
      this.logger.log('AI chat completed', {
        threadId: thread?.id,
        model,
        ...tokens,
      });
    };

    const onClose = () => {
      if (!response.writableFinished) {
        gone = true;
        stream.abort();
      }
    };
    response.once('close', onClose);
    try {
      // Wait for the first chunk before sending headers so pre-stream failures
      // (provider 5xx/4xx) answer as Problem Details instead of a 200 SSE stream.
      const webResponse = stream.toUIMessageStreamResponse({
        headers: {
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        },
        errorText: () => t('ai.errors.unavailable'),
      });
      const reader = webResponse.body?.getReader();
      let first: ReadableStreamReadResult<Uint8Array> | undefined;
      if (reader) {
        first = await reader.read();
        // If the call failed before emitting any chunk, surface the underlying error.
        if (
          first.value &&
          new TextDecoder().decode(first.value).includes('"type":"error"')
        ) {
          await stream.result;
        }
      }
      webResponse.headers.forEach((value, name) => {
        response.setHeader(name, value);
      });
      response.writeHead(webResponse.status);
      response.flushHeaders();
      if (reader) {
        try {
          if (first && !first.done && !gone) {
            response.write(first.value);
          }
          while (!gone) {
            const next = await reader.read();
            if (next.done || gone) break;
            if (!response.write(next.value)) {
              // A client gone while back-pressured never drains: `close` ends the wait too.
              await new Promise<void>((resolve) => {
                const done = () => {
                  response.off('drain', done);
                  response.off('close', done);
                  resolve();
                };
                response.once('drain', done);
                response.once('close', done);
              });
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      // Commit quota and audit before closing the response so subsequent
      // requests immediately see updated token usage.
      await recordTurn();
      if (gone) {
        response.destroy();
      } else {
        response.end();
      }
    } catch (error) {
      stream.abort(error);
      await recordTurn();
      // Nobody is left to answer.
      if (gone) return;
      if (error instanceof AiModelError) {
        this.logger.warn('AI chat failed before stream opened', {
          error: String(error),
        });
        throw new ServiceUnavailableException({
          code: 'ai_unavailable',
          message: t('ai.errors.unavailable'),
        });
      }
      throw error;
    } finally {
      response.off('close', onClose);
    }
  }

  private async assertChatAvailable(principal: RequestPrincipal) {
    const off = await this.offFor(principal);
    if (off === 'unavailable') {
      throw new ServiceUnavailableException({
        code: 'ai_unavailable',
        message: t('ai.unavailable'),
      });
    }
    if (off === 'disabled') {
      throw new ForbiddenException({
        code: 'ai_disabled',
        message: t('ai.disabled'),
      });
    }
    const tenantId = requireTenantId('An AI chat');
    if (principal.tenantId !== tenantId) {
      throw new Error("An AI chat runs in its requester's tenant only.");
    }
  }

  /**
   * Why the helper is off for the principal, or null while it is on: no
   * key on this server (`unavailable`), or the tenant's opt-in off or the
   * operators' enforced platform value (`disabled`). Asked when a run is
   * requested and again when a worker starts it.
   */
  private async offFor(principal: RequestPrincipal) {
    if (!aiEnabled(this.config)) return 'unavailable' as const;
    if (!(await this.settings.get(AI_ENABLED, principal))) {
      return 'disabled' as const;
    }
    return null;
  }

  /**
   * Attaches live `currentStatus` and `result` from `ai_actions` onto prior
   * `approval_required` tool outputs passed to the model, so follow-up turns
   * immediately know whether a proposal was approved, denied, or failed.
   */
  private async enrichActionOutcomes(
    ownerKey: string,
    messages: Omit<UIMessage, 'id'>[],
  ): Promise<Omit<UIMessage, 'id'>[]> {
    const ids = new Set<string>();
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;
      for (const part of msg.parts) {
        const rec = part as Record<string, unknown>;
        if (
          rec.state === 'output-available' &&
          rec.output &&
          typeof rec.output === 'object'
        ) {
          const out = rec.output as Record<string, unknown>;
          if (
            out.status === 'approval_required' &&
            typeof out.actionId === 'string' &&
            UUID_RE.test(out.actionId)
          ) {
            ids.add(out.actionId);
          }
        }
      }
    }
    if (ids.size === 0) return messages;
    const rows = await this.actions.findByIds([...ids], ownerKey);
    if (rows.length === 0) return messages;
    const byId = new Map(rows.map((r) => [r.id, r]));

    return messages.map((msg) => {
      if (msg.role !== 'assistant') return msg;
      return {
        ...msg,
        parts: msg.parts.map((part) => {
          const rec = part as Record<string, unknown>;
          if (
            rec.state !== 'output-available' ||
            !rec.output ||
            typeof rec.output !== 'object'
          ) {
            return part;
          }
          const out = rec.output as Record<string, unknown>;
          if (
            out.status !== 'approval_required' ||
            typeof out.actionId !== 'string'
          ) {
            return part;
          }
          const row = byId.get(out.actionId);
          if (!row) return part;
          return {
            ...rec,
            output: {
              ...out,
              currentStatus: row.status,
              ...(row.result !== null && { result: row.result }),
            },
          } as UIMessage['parts'][number];
        }),
      };
    });
  }

  /** 429 `ai_quota_exceeded` once the tenant's tokens today reach its limit. */
  private async assertQuota() {
    const limit = await this.quotas.limitOf(AI_TOKENS);
    if (limit === null || (await this.quotas.used(AI_TOKENS)) < limit) return;
    const { resetsAt } = periodOf(AI_TOKENS.period);
    throw new HttpException(
      {
        code: 'ai_quota_exceeded',
        message: t('ai.quotaExceeded', {
          args: { limit, resetsAt: resetsAt.toISOString() },
        }),
        quota: { key: AI_TOKENS.key, limit, resetsAt: resetsAt.toISOString() },
        retryAfter: Math.max(
          1,
          Math.ceil((resetsAt.getTime() - Date.now()) / 1000),
        ),
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * What a run spent counts against the quota, even past its limit: what
   * does not fit is added up to the limit, so the next request is refused.
   */
  private async spend(tokens: number) {
    if (tokens <= 0) return;
    const outcome = await this.quotas.tryConsume(AI_TOKENS, tokens);
    if (!outcome.allowed && outcome.limit !== null) {
      await this.quotas.tryConsume(
        AI_TOKENS,
        Math.max(outcome.limit - outcome.used, 0),
      );
    }
  }

  /** A run the principal asked for, with its output while it is kept; else a 404. */
  async status(principal: Principal, id: string): Promise<AiRunView> {
    const row = await this.repository.findById(id);
    // The output is the requester's: what they could read of the record.
    if (!row || row.requestedBy !== principalKey(principal)) {
      throw new NotFoundException(t('ai.runNotFound'));
    }
    let output: Record<string, unknown> | null = null;
    if (row.status === 'completed') {
      const job = await this.queue.getJob(id);
      // The row commits before BullMQ stores the job's result: until the job
      // has finished, the run is still running for its reader.
      if (job && !job.finishedOn) {
        return view({ ...row, status: 'running' }, null);
      }
      // Kept for OUTPUT_KEPT_SECONDS after it finished: BullMQ removes an
      // old job only when a later one finishes, so the age is checked here.
      const kept: unknown =
        job?.finishedOn &&
        Date.now() < job.finishedOn + OUTPUT_KEPT_SECONDS * 1000
          ? job.returnvalue
          : null;
      output =
        kept && typeof kept === 'object'
          ? (kept as Record<string, unknown>)
          : null;
    }
    return view(row, output);
  }

  /** On the worker: asks the provider (or the cache) and completes the run. */
  async run(
    job: AiJob,
    principal: RequestPrincipal | null,
  ): Promise<Record<string, unknown>> {
    const row = await this.repository.updateIn(job.id, OPEN, {
      status: 'running',
    });
    if (!row) {
      throw new UnrecoverableError(`AI run ${job.id} is not open: not run.`);
    }
    if (!principal) throw new AiFailure(AI_ERRORS.principalGone);
    const record = this.sources.get(row.source);
    if (!record) {
      throw new UnrecoverableError(`No AI source "${row.source}".`);
    }
    const task = AI_TASKS[row.task as keyof typeof AI_TASKS] as
      AiTask | undefined;
    if (!task) throw new UnrecoverableError(`No AI task "${row.task}".`);
    // Switched off since it was asked for (the tenant opted out, the
    // operators forced it off, the key removed): the record is not read and
    // nothing is sent. Failed for good, as a refusal is.
    if (await this.offFor(principal)) {
      throw new AiFailure(AI_ERRORS.disabled);
    }
    const content = await this.content(principal, record.subject, row.recordId);
    const cheap = task.tier === 'cheap';
    const model = cheap ? this.config.cheapModel : this.config.model;
    const prompt = framePrompt(task, content);
    // The key names tenant, model and prompt version, plus the exact prompt
    // (so field-level differences between callers never share an answer).
    const cacheKey = `tenant:${requireTenantId('An AI run')}:ai:cache:${createHash(
      'sha256',
    )
      .update(JSON.stringify([task.name, task.version, model, prompt]))
      .digest('hex')}`;
    const ttl = this.config.cacheTtlSeconds;
    let output: Record<string, unknown> | undefined;
    let cached = false;
    let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    let answeredBy = model;
    if (ttl > 0) {
      const hit = await this.redis.get(cacheKey).catch(() => null);
      if (hit) {
        output = JSON.parse(hit) as Record<string, unknown>;
        cached = true;
      }
    }
    if (!output) {
      // What the provider reported, even for an answer that is then refused.
      const spent = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
      let result;
      try {
        // The model is sent the task's JSON Schema; the answer is validated below.
        result = await this.models.generateObject({
          model: cheap ? 'cheap' : 'default',
          label: task.name,
          instructions: task.system,
          prompt,
          schema: unvalidated(task.schema),
          schemaName: 'answer',
          schemaDescription: task.description,
          maxOutputTokens: this.config.maxOutputTokens,
          onUsage: (event) => {
            spent.inputTokens += event.usage.inputTokens;
            spent.outputTokens += event.usage.outputTokens;
            spent.cachedInputTokens += event.usage.cachedInputTokens;
          },
        });
      } catch (error) {
        if (error instanceof AiOutputError) {
          // Not JSON at all. Spent, but unusable: never retried (it would be paid twice).
          await this.complete(row, principal, {
            status: 'failed',
            usage: spent,
            model,
            error: AI_ERRORS.invalid,
          });
          throw new AiFailure(AI_ERRORS.invalid);
        }
        // Rate limit, overload, network, timeout: the queue retries the run.
        if (
          error instanceof AiModelError &&
          !(APICallError.isInstance(error.cause) && !error.cause.isRetryable)
        ) {
          throw new Error(AI_ERRORS.unavailable, { cause: error });
        }
        this.logger.warn('The AI provider refused a run', {
          id: row.id,
          error: String(error),
        });
        throw new AiFailure(AI_ERRORS.rejected);
      }
      usage = {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cachedInputTokens: result.usage.cachedInputTokens,
      };
      answeredBy = result.model.modelId;
      const parsed = task.schema.safeParse(result.object);
      if (!parsed.success) {
        // Spent, but unusable: never retried (it would be paid twice).
        await this.complete(row, principal, {
          status: 'failed',
          usage,
          model: answeredBy,
          error: AI_ERRORS.invalid,
        });
        throw new AiFailure(AI_ERRORS.invalid);
      }
      output = parsed.data as Record<string, unknown>;
      if (ttl > 0) {
        await this.redis
          .set(cacheKey, JSON.stringify(output), 'EX', ttl)
          .catch(() => undefined);
      }
    }
    await this.complete(row, principal, {
      status: 'completed',
      usage,
      model: answeredBy,
      cached,
    });
    // After the commit: a client never hears of a run that rolled back.
    this.realtime.toPrincipal(principal, aiReady, {
      id: row.id,
      subject: row.subject,
      recordId: row.recordId,
      task: row.task,
    });
    this.logger.log('AI run completed', {
      id: row.id,
      task: row.task,
      model: answeredBy,
      cached,
      ...usage,
    });
    return output;
  }

  /**
   * The record as the requester may read it now: its title (the first text
   * field) and its own fields, field-level access applied (what they may
   * not read is never sent). A record gone or no longer theirs fails the run.
   */
  private async content(
    principal: RequestPrincipal,
    subject: string,
    recordId: string,
  ) {
    const { store, presenter, declaration } = this.records.of(subject);
    let shown: Record<string, unknown>;
    try {
      const row = await store.findOne(recordId, { visibleTo: principal });
      shown = await presenter.one(principal, row);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new AiFailure(AI_ERRORS.recordGone);
      }
      throw error;
    }
    const fields: Record<string, string | number | boolean | null> = {};
    for (const name of Object.keys(declaration.fields)) {
      if (!(name in shown)) continue; // not readable by them
      const value = shown[name];
      fields[name] =
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
          ? value
          : JSON.stringify(value);
    }
    const title = Object.values(fields).find((v) => typeof v === 'string');
    return { title: title ?? declaration.noun, fields };
  }

  /** The run's outcome and its audit entry, then its tokens against the quota. */
  private async complete(
    row: AiRunRow,
    principal: RequestPrincipal,
    outcome: {
      status: 'completed' | 'failed';
      usage: {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens: number;
      };
      model: string;
      cached?: boolean;
      error?: AiError;
    },
  ) {
    const done = await this.txHost.withTransaction(async () => {
      const done = await this.repository.updateIn(row.id, OPEN, {
        status: outcome.status,
        model: outcome.model,
        inputTokens: outcome.usage.inputTokens,
        outputTokens: outcome.usage.outputTokens,
        cachedInputTokens: outcome.usage.cachedInputTokens,
        cached: outcome.cached ?? false,
        error: outcome.error ?? null,
      });
      if (!done) return;
      await this.audit.record(principal, {
        action: outcome.status === 'completed' ? 'ai.completed' : 'ai.failed',
        targetType: 'ai_run',
        targetId: row.id,
        details: {
          source: row.source,
          recordId: row.recordId,
          task: row.task,
          promptVersion: row.promptVersion,
          model: outcome.model,
          cached: outcome.cached ?? false,
          ...outcome.usage,
          ...(outcome.error ? { error: outcome.error } : {}),
        },
      });
      return done;
    });
    // Here: once the run is no longer open, fail() tells nobody.
    if (done && outcome.error) {
      this.tellFailed(principal, done, outcome.error);
    }
    await this.spend(billableTokens(outcome.usage));
  }

  /**
   * A run that failed for good: state and audit in one transaction, then the
   * requester told. Idempotent (only an open run fails).
   */
  async fail(
    job: AiJob,
    reason: AiError,
    principal: Pick<Principal, 'kind' | 'id'> = job.principal,
  ) {
    const failed = await this.txHost.withTransaction(async () => {
      const failed = await this.repository.updateIn(job.id, OPEN, {
        status: 'failed',
        error: reason,
      });
      if (failed) {
        await this.audit.record(principal as Principal, {
          action: 'ai.failed',
          targetType: 'ai_run',
          targetId: failed.id,
          details: {
            source: failed.source,
            recordId: failed.recordId,
            task: failed.task,
            error: reason,
          },
        });
      }
      return failed;
    });
    if (failed) this.tellFailed(principal, failed, reason);
  }

  /** After the commit that failed the run: the one `ai.failed` its requester hears. */
  private tellFailed(
    principal: Pick<Principal, 'kind' | 'id'>,
    run: AiRunRow,
    error: AiError,
  ) {
    this.realtime.toPrincipal(principal, aiFailed, {
      id: run.id,
      subject: run.subject,
      recordId: run.recordId,
      error,
    });
  }

  /** The reason a failure carries, when it is one of ours. */
  reasonOf(error: Error): AiError {
    return error instanceof AiFailure
      ? error.code
      : (Object.values(AI_ERRORS) as string[]).includes(error.message)
        ? (error.message as AiError)
        : AI_ERRORS.unavailable;
  }
}

/**
 * The task's schema as the model is sent it (its JSON Schema), but without
 * the package's validation: an answer that does not match rejects with an
 * AiOutputError that carries no token usage, and the run must still count
 * the tokens it spent against the tenant's quota. The run validates the
 * answer itself, right after. Custom code: the package has no option for it.
 */
const unvalidated = (schema: AiTask['schema']): AiSchema => ({
  '~standard': {
    ...schema['~standard'],
    validate: (value: unknown) => ({ value }),
  },
});

/**
 * The user message: the record as data between tags. JSON escapes quotes and
 * the angle brackets are escaped too, so the content cannot close the tag
 * and pass for instructions; the system prompt says what it is.
 */
const framePrompt = (
  task: AiTask,
  content: { title: string; fields: Record<string, unknown> },
) =>
  `Task: ${task.description}\n<record>\n${JSON.stringify({
    title: content.title,
    fields: content.fields,
  }).replaceAll('<', '\\u003c')}\n</record>`;

const view = (
  row: AiRunRow,
  output: Record<string, unknown> | null,
): AiRunView => ({
  id: row.id,
  source: row.source,
  subject: row.subject,
  recordId: row.recordId,
  task: row.task,
  promptVersion: row.promptVersion,
  model: row.model,
  status: row.status,
  output,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  cachedInputTokens: row.cachedInputTokens,
  cached: row.cached,
  error: row.error ? t(`ai.errors.${row.error}`) : null,
  errorCode: row.error,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** Prior persisted messages sent to the model per turn, at most. */
const MAX_THREAD_CONTEXT_MESSAGES = 50;

/**
 * Past the maximum, the oldest messages leave this many at a time, not a
 * pair a turn: the history's start stays put for 10 turns, so the provider's
 * prompt cache keeps matching it. A start that moved every turn re-sent the
 * whole history uncached on every turn of a long thread.
 */
const THREAD_CONTEXT_STEP = 20;

/** The first of a thread's `total` stored messages sent to the model. */
export function threadContextStart(total: number): number {
  const over = total - MAX_THREAD_CONTEXT_MESSAGES;
  return over > 0
    ? Math.ceil(over / THREAD_CONTEXT_STEP) * THREAD_CONTEXT_STEP
    : 0;
}

/** Maximum length for an auto-derived thread title. */
const MAX_DERIVED_TITLE_LENGTH = 80;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeParts(
  msg: AiChatRequest['messages'][number],
): UIMessage['parts'] {
  return (msg.parts ?? [
    { type: 'text', text: msg.content ?? '' },
  ]) as UIMessage['parts'];
}

/**
 * Strips raw base64 data URLs from persisted `file` parts so Postgres `jsonb`
 * rows stay compact while keeping filename and mediaType metadata for history
 * rendering. The full file payload is sent live to the provider on its turn.
 */
function sanitizePartsForStorage(
  parts: UIMessage['parts'],
): UIMessage['parts'] {
  return parts.map((part) => {
    if (part.type !== 'file') return part;
    const file = part as {
      type: 'file';
      mediaType?: string;
      filename?: string;
      url?: string;
    };
    return {
      type: 'file',
      mediaType: file.mediaType ?? 'application/octet-stream',
      ...(file.filename && { filename: file.filename }),
      url: '',
    } as UIMessage['parts'][number];
  });
}

/**
 * Drops `reasoning` parts and provider-specific metadata from prior turns
 * before calling `convertToModelMessages()`, and replaces archived `file`
 * stubs (whose base64 data was stripped at storage time) with a short text
 * marker so subsequent turns replay cleanly across all providers.
 */
function stripReasoningForModel(
  messages: Omit<UIMessage, 'id'>[],
): Omit<UIMessage, 'id'>[] {
  return messages
    .map((msg) => ({
      ...msg,
      parts: msg.parts
        .filter((part) => part.type !== 'reasoning')
        .map((part) => {
          if (part.type === 'file') {
            const file = part as {
              type: 'file';
              mediaType?: string;
              filename?: string;
              url?: string;
            };
            if (!file.url) {
              return {
                type: 'text',
                text: `[Attached file: ${file.filename ?? 'attachment'} (${file.mediaType ?? 'file'})]`,
              } as UIMessage['parts'][number];
            }
          }
          if (
            !('providerMetadata' in part) &&
            !('callProviderMetadata' in part)
          ) {
            return part;
          }
          const copy = { ...(part as Record<string, unknown>) };
          delete copy.providerMetadata;
          delete copy.callProviderMetadata;
          return copy as UIMessage['parts'][number];
        }),
    }))
    .filter((msg) => msg.parts.length > 0);
}

/**
 * Replays the stream's buffered UI message chunks through AI SDK's
 * `readUIMessageStream` to produce the exact canonical `UIMessage.parts`
 * (including tool calls, outputs, and prose) for persistence.
 */
async function collectAssistantParts(
  stream: ReturnType<Models['streamText']>,
): Promise<UIMessage['parts']> {
  let latest: UIMessage | undefined;
  try {
    for await (const snapshot of readUIMessageStream({
      stream: stream.toUIMessageStream(),
    })) {
      latest = snapshot;
    }
  } catch {
    // Keep the last valid snapshot if the stream aborted or ended with an error chunk.
  }
  return latest?.parts ?? [];
}

function deriveThreadTitle(parts: UIMessage['parts']): string {
  const raw = parts
    .filter(
      (part): part is Extract<UIMessage['parts'][number], { type: 'text' }> =>
        part.type === 'text',
    )
    .map((part) => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  if (raw.length <= MAX_DERIVED_TITLE_LENGTH) return raw;
  return `${raw.slice(0, MAX_DERIVED_TITLE_LENGTH - 1).trimEnd()}…`;
}

function encodeThreadCursor(row: AiThreadRow): string {
  return `${row.lastMessageAt.toISOString()}|${row.id}`;
}

function decodeThreadCursor(raw: string): ThreadCursor {
  const sep = raw.indexOf('|');
  if (sep <= 0) {
    throw new BadRequestException({
      code: 'validation_failed',
      message: t('ai.invalidCursor'),
    });
  }
  const iso = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  const lastMessageAt = new Date(iso);
  if (Number.isNaN(lastMessageAt.getTime()) || !UUID_RE.test(id)) {
    throw new BadRequestException({
      code: 'validation_failed',
      message: t('ai.invalidCursor'),
    });
  }
  return { lastMessageAt, id };
}

const threadView = (row: AiThreadRow): AiThreadView => ({
  id: row.id,
  title: row.title,
  lastMessageAt: row.lastMessageAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const messageView = (row: AiMessageRow): AiMessageView => ({
  id: row.id,
  role: row.role,
  parts: row.parts as AiMessageView['parts'],
  model: row.model,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  cachedInputTokens: row.cachedInputTokens,
  createdAt: row.createdAt.toISOString(),
});

interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

/** How long a provider's prompt cache keeps what it read (Anthropic: 5 minutes). */
const PROMPT_CACHE_MS = 5 * 60_000;

/** Roughly the tokens of a text, or of a value as JSON: one for 4 bytes, in any script. */
const roughTokens = (value: unknown) =>
  Math.ceil(
    Buffer.byteLength(
      typeof value === 'string' ? value : (JSON.stringify(value) ?? ''),
    ) / 4,
  );

function roughPartTokens(part: UIMessage['parts'][number]): number {
  if (part.type !== 'file') return roughTokens(part);
  // Models scale a picture down: its file's size says nothing.
  if (part.mediaType.startsWith('image/')) return 1600;
  // A page of a PDF is about 75 KB and 3,000 tokens; the other files are text.
  const bytesPerToken = part.mediaType === 'application/pdf' ? 25 : 4;
  return Math.ceil(dataUrlBytes(part.url) / bytesPerToken);
}

/**
 * Roughly what the first step of a chat reads. The provider has a part of it
 * in its prompt cache: what every chat repeats (the instructions, the tools)
 * and, in a thread that was just used (`recent`), all but the last message.
 */
export function estimateRequest(
  repeated: unknown,
  messages: Pick<UIMessage, 'parts'>[],
  recent: boolean,
): ChatUsage {
  const size = (some: typeof messages) =>
    some
      .flatMap(({ parts }) => parts)
      .reduce((sum, part) => sum + roughPartTokens(part), 0);
  const cachedInputTokens =
    roughTokens(repeated) + (recent ? size(messages.slice(0, -1)) : 0);
  return {
    inputTokens:
      cachedInputTokens + size(recent ? messages.slice(-1) : messages),
    outputTokens: 0,
    cachedInputTokens,
  };
}

/**
 * Roughly what the step (0-based) that was cut short used. It wrote what the
 * answer has of it, and read what the step before it read (`before`), wrote
 * and got from its tools.
 * shortcut: reasoning the provider hides is not in the answer and not counted, ask the provider for the response's usage when that matters.
 */
export function estimateStep(
  answer: UIMessage['parts'],
  step: number,
  before: ChatUsage,
): ChatUsage {
  const cut = { ...before, outputTokens: 0 };
  cut.inputTokens += before.outputTokens;
  let index = -1;
  for (const part of answer) {
    if (part.type === 'step-start') index += 1;
    if (index === step - 1 && 'output' in part) {
      cut.inputTokens += roughTokens(part.output);
    }
    if (index === step && ('text' in part || 'input' in part)) {
      cut.outputTokens += roughTokens('text' in part ? part.text : part.input);
    }
  }
  return cut;
}

const CACHED_INPUT_QUOTA_WEIGHT = 0.1;

/**
 * Tokens metered against `ai.tokensPerDay`: uncached input and output count at
 * 1.0x, while prompt-cache reads (`cachedInputTokens`, already included in
 * `inputTokens`) count at 0.1x to reflect provider caching discounts.
 */
export function billableTokens(usage: ChatUsage): number {
  const input = Math.max(0, usage.inputTokens);
  const output = Math.max(0, usage.outputTokens);
  const cached = Math.min(Math.max(0, usage.cachedInputTokens), input);
  return (
    input - cached + Math.ceil(cached * CACHED_INPUT_QUOTA_WEIGHT) + output
  );
}
