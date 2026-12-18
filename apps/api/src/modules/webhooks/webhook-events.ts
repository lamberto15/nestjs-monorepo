import { DiscoveryService } from '@nestjs/core';
import type { z } from 'zod';
import type { DomainEvent } from '../../core/outbox/events.js';
import { type RecordDeclaration, recordValues } from '../records/record.js';

/** Canonical outbox identity of the event being turned into webhook/feed `data`. */
export interface WebhookEventMeta {
  id: string;
  occurredAt: Date;
}

/**
 * A domain event that API clients may receive as a webhook, declared by the
 * module that owns the event, in its own imports:
 * `WebhooksModule.forFeature([{ event: noteCreated, … }])` (README.md).
 */
export interface WebhookEvent<P = unknown> {
  /** The domain event (core/outbox); its type is the webhook's. */
  event: DomainEvent<P>;
  /** What the event types catalog says of it. */
  description: string;
  /**
   * The public payload, the webhook's `data`: the event's payload parsed
   * with it, so a key it doesn't declare never leaves the app (Zod objects
   * drop unknown keys).
   */
  data: z.ZodType;
  /**
   * Optional projector building the object validated by `data` from the event's
   * payload and its canonical outbox `meta` (`{ id, occurredAt }`), shared by
   * both outgoing webhooks and `modules/feed`.
   */
  build?: (payload: never, meta: WebhookEventMeta) => unknown;
  /**
   * The subject a client must be allowed to `read` to receive it, with
   * `data` as the record: conditions decide per event, and the fields
   * the client may not read are left out.
   */
  subject: string;
  /**
   * A record's event (`WebhooksModule.forRecord()`), its declaration: its
   * payload is `{ subject, id, by, record }`, `data` describes the
   * `record`, and the client's right to read it is checked as the record
   * was before it went to the recycle bin, so a deletion reaches who could
   * read it.
   */
  record?: RecordDeclaration;
  /**
   * Whether `modules/feed` records this event. Defaults to `true` (except for
   * events with `to`, which never enter the feed); set `false` for webhook-only
   * events.
   */
  feed?: boolean;
  /**
   * An event for one API client (a notification addressed to it): the id of
   * the only client that receives it, from the payload. Its own message
   * needs no read permission, so `subject` is only a name here.
   */
  to?: (payload: never) => string | undefined;
}

/**
 * The event's public `data`: its payload (a record event's `record`, or the
 * output of `definition.build(payload, meta)` when declared) parsed with
 * `definition.data`, or undefined when it doesn't match.
 */
export function publicData(
  definition: WebhookEvent,
  payload: unknown,
  meta: WebhookEventMeta,
) {
  const raw = definition.record
    ? (payload as { record: unknown }).record
    : payload;
  const input = definition.build
    ? (definition.build as (p: unknown, m: WebhookEventMeta) => unknown)(
        raw,
        meta,
      )
    : raw;
  const parsed = definition.data.safeParse(input);
  return parsed.success ? (parsed.data as Record<string, unknown>) : undefined;
}

/**
 * What a reader's right to `read` the subject is checked against: the
 * data, and a record's as its columns (a money pair, where the data has
 * one object) as it was before a deletion (the bin hides it from
 * everyone), so a deletion reaches who could read the record.
 */
export const readableAs = (
  definition: WebhookEvent,
  data: Record<string, unknown>,
) =>
  definition.record
    ? { ...recordValues(definition.record, data), deletedAt: null }
    : data;

/** The webhook events a provider of `forFeature()` carries: how the catalog finds them. */
export const WebhookEvents =
  DiscoveryService.createDecorator<readonly WebhookEvent<unknown>[]>();

/**
 * The reserved test event (`POST …/webhook-endpoints/{id}/test`): not in
 * the catalog, so subscribing to it is a 400; it reaches only the endpoint
 * it was sent to.
 */
export const TEST_EVENT_TYPE = 'webhook.test';
