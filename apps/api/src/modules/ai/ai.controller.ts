import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node';
import { minutes } from '@nestjs/throttler';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Principal, RequestPrincipal } from '../../iam/auth/principal.js';
import { UserThrottle } from '../../iam/auth/user-throttle.guard.js';
import {
  type AiChatRequest,
  aiChatRequestSchema,
  type AiRequest,
  aiQueuedSchema,
  aiRequestSchema,
  aiRunSchema,
  type AiThreadCreate,
  aiThreadCreateSchema,
  aiThreadDetailSchema,
  type AiThreadListQuery,
  aiThreadListQuerySchema,
  aiThreadPageSchema,
  type AiThreadRewind,
  aiThreadRewindSchema,
  aiThreadSchema,
  type AiThreadUpdate,
  aiThreadUpdateSchema,
  aiUsageSchema,
} from './ai.schemas.js';
import { AiService } from './ai.service.js';

/**
 * The AI helper: asking is a request that answers 202 at once; a worker
 * calls the provider with the record's fields the caller may read, and the
 * answer is read here (the requester only).
 */
@ApiTags('ai')
@ApiBearerAuth('api-key')
@ApiBearerAuth('user-token')
@ApiCookieAuth('user-session')
@ApiUnauthorizedResponse({ description: 'No valid API key or session.' })
@Can.Anyone() // Checked by the service: whoever may read the record.
@Controller('ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Post('runs')
  @HttpCode(HttpStatus.ACCEPTED)
  // Each one is a paid call: 20 a minute per user (the tenant's daily tokens are a quota).
  @UserThrottle({ limit: 20, ttl: minutes(1) })
  @ApiOperation({
    summary: 'Ask the AI helper about a record',
    description:
      "Whoever may read the record. Answers at once with the run id; a worker sends the record's fields you may read to the provider and keeps a structured answer for an hour. Follow it at GET /v1/ai/runs/{id}; your realtime connection hears `ai.ready { id, subject, recordId, task }` or `ai.failed { id, subject, recordId, error }`. Off until the tenant sets `ai.enabled`. Audited (ai.requested, ai.completed).",
  })
  @ApiAcceptedResponse({ standardSchema: aiQueuedSchema })
  @ApiForbiddenResponse({
    description: 'The tenant has not turned it on (ai_disabled).',
  })
  @ApiNotFoundResponse({
    description: 'No such kind of record, or a record you may not read.',
  })
  @ApiConflictResponse({
    description:
      'Yours is still running for this record and task (ai_pending).',
  })
  @ApiTooManyRequestsResponse({
    description:
      "More than 20 a minute from one user (rate_limited), or the tenant's daily token quota is used up (ai_quota_exceeded).",
  })
  @ApiServiceUnavailableResponse({
    description: 'The helper is not set up on this server (ai_unavailable).',
  })
  request(
    @CurrentUser() user: RequestPrincipal,
    @Body({ schema: aiRequestSchema }) body: AiRequest,
    @Ip() ip: string,
  ) {
    return this.ai.request(user, body, ip);
  }

  @Get('runs/:id')
  @ApiOperation({
    summary: 'A run you asked for: its state, then the answer',
    description:
      "Only the principal who asked. `completed`: `output` is the answer in the task's shape (kept an hour, then null), with the model id and prompt version that produced it and the tokens used.",
  })
  @ApiOkResponse({ standardSchema: aiRunSchema })
  @ApiNotFoundResponse()
  status(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ai.status(user, id);
  }

  @Get('usage')
  @ApiOperation({
    summary: 'Current AI provider, model tiers, and daily token quota usage',
    description:
      'Returns the configured provider name, model IDs for `default` and `cheap` tiers, and the active tenant’s `ai.tokensPerDay` usage and reset timestamp.',
  })
  @ApiOkResponse({ standardSchema: aiUsageSchema })
  usage() {
    return this.ai.usage();
  }

  @Get('threads')
  @ApiOperation({
    summary: 'List your AI assistant conversation threads',
    description:
      'Returns your own conversation threads in the active tenant, most recently active first (keyset-paginated via `cursor`).',
  })
  @ApiOkResponse({ standardSchema: aiThreadPageSchema })
  listThreads(
    @CurrentUser() user: Principal,
    @Query({ schema: aiThreadListQuerySchema }) query: AiThreadListQuery,
  ) {
    return this.ai.listThreads(user, query);
  }

  @Post('threads')
  @HttpCode(HttpStatus.CREATED)
  @UserThrottle({ limit: 30, ttl: minutes(1) })
  @ApiOperation({
    summary: 'Create an AI assistant conversation thread',
    description:
      'Creates a private conversation thread in the active tenant. Pass its `id` as `threadId` to `POST /v1/ai/chat` to persist turns.',
  })
  @ApiCreatedResponse({ standardSchema: aiThreadSchema })
  @ApiForbiddenResponse({
    description: 'The tenant has not turned it on (ai_disabled).',
  })
  @ApiServiceUnavailableResponse({
    description: 'The helper is not set up on this server (ai_unavailable).',
  })
  createThread(
    @CurrentUser() user: RequestPrincipal,
    @Body({ schema: aiThreadCreateSchema }) body: AiThreadCreate,
  ) {
    return this.ai.createThread(user, body);
  }

  @Get('threads/:id')
  @ApiOperation({
    summary: 'Get one AI assistant conversation thread with its messages',
    description:
      'Returns the thread metadata and its messages in canonical AI SDK UIMessage shape. Only the principal who created it may read it.',
  })
  @ApiOkResponse({ standardSchema: aiThreadDetailSchema })
  @ApiNotFoundResponse()
  getThread(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ai.getThread(user, id);
  }

  @Patch('threads/:id')
  @ApiOperation({
    summary: 'Rename an AI assistant conversation thread',
  })
  @ApiOkResponse({ standardSchema: aiThreadSchema })
  @ApiNotFoundResponse()
  updateThread(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: aiThreadUpdateSchema }) body: AiThreadUpdate,
  ) {
    return this.ai.updateThread(user, id, body);
  }

  @Post('threads/:id/rewind')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Rewind an AI assistant thread back to an earlier message',
    description:
      'Permanently removes every message after `messageId` in the thread and returns the remaining messages. Audited (`ai.threadRewound`).',
  })
  @ApiOkResponse({ standardSchema: aiThreadDetailSchema })
  @ApiNotFoundResponse()
  rewindThread(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: aiThreadRewindSchema }) body: AiThreadRewind,
    @Ip() ip: string,
  ) {
    return this.ai.rewindThread(user, id, body.messageId, ip);
  }

  @Delete('threads/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete an AI assistant conversation thread and its messages',
    description:
      'Permanently deletes the thread and all of its messages. Audited (`ai.threadDeleted`).',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  deleteThread(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Ip() ip: string,
  ) {
    return this.ai.deleteThread(user, id, ip);
  }

  @Post('chat')
  @HttpCode(HttpStatus.OK)
  @UserThrottle({ limit: 20, ttl: minutes(1) })
  @ApiOperation({
    summary: 'Stream a permission-aware AI assistant reply (SSE)',
    description:
      'Streams an AI SDK UI message stream (`text/event-stream`) with read-only workspace tools executed as the signed-in caller inside their tenant. Pass `threadId` to load history from the server and persist the turn; omit `threadId` for a stateless call. Off until `AI_PROVIDER` is configured and the tenant enables `ai.enabled`. Audited (`ai.chat`, metadata only) and metered against `ai.tokensPerDay`.',
  })
  @ApiOkResponse({
    description: 'Server-Sent Events UI message stream (`text/event-stream`).',
  })
  @ApiForbiddenResponse({
    description: 'The tenant has not turned it on (ai_disabled).',
  })
  @ApiNotFoundResponse({
    description: 'The referenced `threadId` does not exist or is not yours.',
  })
  @ApiTooManyRequestsResponse({
    description:
      "More than 20 a minute from one user (rate_limited), or the tenant's daily token quota is used up (ai_quota_exceeded).",
  })
  @ApiServiceUnavailableResponse({
    description: 'The helper is not set up on this server (ai_unavailable).',
  })
  chat(
    @CurrentUser() user: RequestPrincipal,
    @Body({ schema: aiChatRequestSchema }) body: AiChatRequest,
    @Req() req: NodeRequest,
    @Res() res: NodeResponse,
    @Ip() ip: string,
  ) {
    return this.ai.chat(user, body, req, res, ip);
  }
}
