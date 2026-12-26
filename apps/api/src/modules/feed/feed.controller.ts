import { Controller, Get, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiGoneResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Principal } from '../../iam/auth/principal.js';
import {
  type FeedQuery,
  feedPageSchema,
  feedQuerySchema,
} from './feed.schemas.js';
import { FeedService } from './feed.service.js';

/**
 * The tenant's events after a cursor, for a client catching up. Anyone
 * signed in reads it; each event is shown only to who may read its subject.
 */
@ApiTags('feed')
@ApiBearerAuth('api-key')
@ApiBearerAuth('user-token')
@ApiCookieAuth('user-session')
@ApiUnauthorizedResponse({ description: 'No valid API key or session.' })
@Controller('feed')
export class FeedController {
  constructor(private readonly feed: FeedService) {}

  @Get()
  @Can.Anyone() // Each event is checked against the caller's read permission on its subject.
  @ApiOperation({
    summary: 'The events after a cursor, oldest first',
    description:
      'The event types of `GET /v1/webhook-event-types`, in the order they reached the feed, about a second after their change committed. An event appears after the cursor, never before it: a client that keeps `nextCursor` and reads from it misses none. Only events whose subject you may read are listed, without the fields you may not read; `nextCursor` moves past the others too. Events are kept FEED_RETENTION_DAYS (14 by default).',
  })
  @ApiOkResponse({ standardSchema: feedPageSchema })
  @ApiBadRequestResponse({
    description:
      'A malformed cursor (validation_failed), or one past the end of this feed (feed_cursor_unknown).',
  })
  @ApiGoneResponse({
    description:
      'Events after the cursor are no longer kept (feed_cursor_expired): reload, then read without a cursor.',
  })
  read(
    @CurrentUser() user: Principal,
    @Query({ schema: feedQuerySchema }) query: FeedQuery,
  ) {
    return this.feed.read(user, query);
  }
}
