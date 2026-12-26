import {
  Body,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  type Type,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import {
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import type { ListQuery } from '../../core/http/list-query.js';
import { IdempotentRoute } from '../../core/idempotency/idempotent-route.js';
import type { Principal } from '../../iam/auth/principal.js';
import { RecordController } from '../records/record-extension.js';
import { aNoun, type RecordDeclaration } from '../records/record.js';
import { JOURNAL_LIST } from './journal.lists.js';
import {
  type JournalEntryCreate,
  journalEntryCreateSchema,
  journalEntrySchema,
  journalPageSchema,
} from './journal.schemas.js';
import { JournalService } from './journal.service.js';

/** `/<path>/{id}/journal`: what happened to a record. */
export function journalController(record: RecordDeclaration): Type {
  const { noun, subject } = record;

  @ApiNotFoundResponse({
    description: `No such ${noun} (or you may not read it).`,
  })
  @RecordController(record, ':id/journal', 'Journal')
  class JournalRoutes {
    constructor(private readonly journal: JournalService) {}

    @Get()
    @Can.Anyone() // Checked by JournalService: reading the record.
    @ApiOperation({
      summary: `${aNoun(record)}'s journal, newest first`,
      description:
        'What happened to it: calls, messages, statuses. Cursor pages; `?kind=call`, `?author=user:<id>`, `?at.gte=`, `?sort=at` for the oldest first.',
    })
    @ApiOkResponse({ standardSchema: journalPageSchema })
    async list(
      @CurrentUser() user: Principal,
      @Param('id', ParseUUIDPipe) id: string,
      @Query({ schema: JOURNAL_LIST.schema }) query: ListQuery,
    ) {
      return JOURNAL_LIST.pick(
        await this.journal.list(user, subject, id, query),
        query,
      );
    }

    @Post()
    @Can.Anyone() // Checked by JournalService: changing the record.
    @IdempotentRoute({ required: false })
    @ApiOperation({
      summary: `Add an entry to ${aNoun(record)}'s journal`,
      description: `For whoever may change the ${noun} (\`${subject}.update\`). An entry is never changed nor removed: correct one with another. Not audited on its own (the journal is the log). A client that retries sends an \`Idempotency-Key\`, so the entry is there once.`,
    })
    @ApiCreatedResponse({ standardSchema: journalEntrySchema })
    @ApiForbiddenResponse({ description: `You may not change the ${noun}.` })
    add(
      @CurrentUser() user: Principal,
      @Param('id', ParseUUIDPipe) id: string,
      @Body({ schema: journalEntryCreateSchema }) entry: JournalEntryCreate,
    ) {
      return this.journal.add(user, subject, id, entry);
    }
  }
  return JournalRoutes;
}
