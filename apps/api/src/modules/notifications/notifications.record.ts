import {
  Delete,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  type Type,
} from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { AuthorizationService, Can } from '@nestjs/authorization';
import {
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { z } from 'zod';
import { publishSchemas } from '../../core/http/openapi.js';
import { currentAuditRun } from '../../iam/audit/audit-run.js';
import { notWhileImpersonating } from '../../iam/auth/impersonation.js';
import { type Principal, principalKey } from '../../iam/auth/principal.js';
import type { RecordDeclaration, RecordRow } from '../records/record.js';
import {
  InjectRecord,
  RecordController,
  RecordExtension,
  type RecordChange,
  type RecordHooks,
} from '../records/record-extension.js';
import { relationTitle } from '../records/record-relations.js';
import { Records } from '../records/records.service.js';
import {
  MAX_RECIPIENTS,
  NotificationsService,
  type NotifyInput,
} from './notifications.service.js';
import { defineNotifications } from './notifications.types.js';
import { SubscriptionsService } from './subscriptions.service.js';

/** The notifications a watched record sends: one type for every record (texts: i18n/en.json). */
export const RECORD_NOTIFICATIONS = defineNotifications([
  {
    // A watched record was changed by someone else: bundled in a daily mail by default.
    type: 'record.changed',
    email: 'daily',
    data: z.object({
      subject: z.string(),
      recordId: z.uuid(),
      noun: z.string(),
      title: z.string(),
      by: z.string(),
    }),
  },
  {
    // Watched records changed by a bulk run: one per run and watcher,
    // counted up, opening the list of what the run changed.
    type: 'record.bulk-changed',
    email: 'daily',
    data: z.object({
      subject: z.string(),
      runId: z.uuid(),
      noun: z.string(),
      title: z.string(),
      by: z.string(),
    }),
  },
]);

/**
 * What a notification calls a record: its title (relationTitle()), else its
 * type, with its number when it has one (modules/sequences). `row`: what the
 * reader may read of it.
 */
export function recordName(
  record: RecordDeclaration,
  row: Record<string, unknown>,
): string {
  const title = row[relationTitle(record) ?? ''];
  if (typeof title === 'string' && title) return title;
  const { number } = row;
  return typeof number === 'string' ? `${record.noun} ${number}` : record.noun;
}

/** Tells people about a record: the one way a notification names one (its watchers, comments, acknowledgments). */
@Injectable()
export class RecordNotices {
  constructor(
    private readonly subscriptions: SubscriptionsService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Notifies those of `to` who may read the record now, each with the name
   * they may read (`data.title`): a title a role hides is not told here.
   */
  async send(
    record: RecordDeclaration,
    row: RecordRow,
    to: readonly string[],
    { data, ...notice }: Omit<NotifyInput, 'to'>,
  ) {
    const named = [relationTitle(record), 'number'].filter(
      (field) => field !== null && !!row[field],
    ) as string[];
    // In groups under notify()'s cap, so no number of watchers stops a change.
    for (let i = 0; i < to.length; i += MAX_RECIPIENTS) {
      let left = to.slice(i, i + MAX_RECIPIENTS);
      // Those who may read its title; of the others, its number; then the rest.
      for (const field of [...named, undefined]) {
        const readers = await this.subscriptions.readers(
          record.subject,
          row,
          left,
          field,
        );
        left = left.filter((key) => !readers.includes(key));
        if (!readers.length) continue;
        const title = recordName(record, field ? { [field]: row[field] } : {});
        await this.notifications.notify({
          ...notice,
          to: readers,
          data: { ...data, title },
        });
      }
    }
  }
}

const watchingSchema = z
  .object({ watching: z.boolean() })
  .meta({ id: 'Watching' });

// The record panels type their answers from it, with or without a feature.
publishSchemas('watching', watchingSchema);

/**
 * What watching adds to a record: its creator watches it from the start,
 * `?include=watching` says whether the reader does, whoever watches hears of
 * a change by someone else (by a bulk run, one per run, opening the list of
 * the records it changed), and a record gone for good has no watchers.
 */
@RecordExtension()
@Injectable()
export class WatchingExtension implements RecordHooks {
  readonly capability = 'watch';
  readonly include = {
    name: 'watching',
    values: async (principal: Principal, ids: string[]) => {
      const watching = await this.subscriptions.watching(
        principal,
        this.record.subject,
        ids,
      );
      return new Map(ids.map((id) => [id, watching.has(id)]));
    },
  };
  constructor(
    @InjectRecord() readonly record: RecordDeclaration,
    private readonly subscriptions: SubscriptionsService,
    private readonly notices: RecordNotices,
  ) {}

  async created({ row }: RecordChange) {
    // The owner is a key (`user:<id>`): a system or unknown one watches nothing.
    const [kind, id] = row.ownerId.split(':');
    if ((kind === 'user' || kind === 'client') && id) {
      await this.subscriptions.subscribe(
        { kind, id },
        { subject: this.record.subject, recordId: row.id },
      );
    }
  }

  async updated({ after, by }: { after: RecordRow; by: Principal }) {
    const { subject, noun, path } = this.record;
    const watchers = await this.subscriptions.watchers({
      subject,
      recordId: after.id,
    });
    const data = { subject, noun, by: by.name };
    const runId = currentAuditRun();
    await this.notices.send(
      this.record,
      after,
      // Whoever made the change knows.
      watchers.filter((watcher) => watcher !== principalKey(by)),
      // Repeated changes collapse into one notification, counted up: a
      // record's, or a run's (its link lists the records the run changed).
      runId
        ? {
            type: 'record.bulk-changed',
            data: { ...data, runId },
            key: `record.bulk-changed:${runId}`,
            link: `/${path}?bulkRun=${runId}`,
          }
        : {
            type: 'record.changed',
            data: { ...data, recordId: after.id },
            key: `record.changed:${after.id}`,
            link: `/${path}/${after.id}`,
          },
    );
  }

  async purged({ ids }: { ids: readonly string[] }) {
    await this.subscriptions.forget(this.record.subject, ids);
  }

  async merged({ from, to }: { from: RecordRow; to: RecordRow }) {
    await this.subscriptions.merge(this.record.subject, from.id, to.id);
  }
}

/** `POST|DELETE /<path>/{id}/watch`: whoever may read the record watches it, and stops. */
export function watchRoutes(record: RecordDeclaration): Type {
  @ApiForbiddenResponse({ description: '`not_while_impersonating`.' })
  @RecordController(record, ':id/watch', 'Watch')
  class WatchRoutes {
    constructor(
      private readonly records: Records,
      private readonly subscriptions: SubscriptionsService,
      private readonly authorization: AuthorizationService,
    ) {}

    @Post()
    @HttpCode(HttpStatus.OK)
    @Can.Anyone() // Checked below: reading the record.
    @ApiOperation({
      summary: `Watch a ${record.noun}: be told when it changes`,
    })
    @ApiOkResponse({ standardSchema: watchingSchema })
    @ApiNotFoundResponse()
    async watch(
      @CurrentUser() user: Principal,
      @Param('id', ParseUUIDPipe) id: string,
    ) {
      notWhileImpersonating(user);
      const { store, feature } = this.records.of(record.subject);
      // Unreadable: the 404 of a missing one.
      const row = await store.findOne(id, { visibleTo: user });
      await this.authorization.authorize(
        feature.policy as unknown as Type<{
          read(...args: unknown[]): boolean;
        }>,
        'read',
        user,
        row,
      );
      await this.subscriptions.subscribe(user, {
        subject: record.subject,
        recordId: id,
      });
      return { watching: true };
    }

    @Delete()
    @HttpCode(HttpStatus.NO_CONTENT)
    @Can.Anyone() // Stopping needs nothing more than watching.
    @ApiOperation({ summary: `Stop watching a ${record.noun}` })
    @ApiNoContentResponse()
    @ApiNotFoundResponse({ description: 'You were not watching it.' })
    async unwatch(
      @CurrentUser() user: Principal,
      @Param('id', ParseUUIDPipe) id: string,
    ) {
      notWhileImpersonating(user);
      await this.subscriptions.remove(user, {
        subject: record.subject,
        recordId: id,
      });
    }
  }
  return WatchRoutes;
}
