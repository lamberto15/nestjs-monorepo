import { DiscoveryService } from '@nestjs/core';
import type { z } from 'zod';
import type { DomainEvent } from '../../core/outbox/events.js';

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
   * The subject a client must be allowed to `read` to receive it, with
   * `data` as the record: conditions decide per event, and the fields
   * the client may not read are left out.
   */
  subject: string;
  /**
   * A record's event (`WebhooksModule.forRecord()`): its payload is
   * `{ subject, id, by, record }`, `data` describes the `record`, and
   * the client's right to read it is checked as the record was before it
   * went to the recycle bin, so a deletion reaches who could read it.
   */
  record?: boolean;
  /**
   * An event for one API client (a notification addressed to it): the id of
   * the only client that receives it, from the payload. Its own message
   * needs no read permission, so `subject` is only a name here.
   */
  to?: (payload: never) => string | undefined;
}

/**
 * The event's public `data`: its payload (a record event's `record`) parsed
 * with the declaration's `data`, or undefined when it doesn't match.
 */
export function publicData(definition: WebhookEvent, payload: unknown) {
  const parsed = definition.data.safeParse(
    definition.record ? (payload as { record: unknown }).record : payload,
  );
  return parsed.success ? (parsed.data as Record<string, unknown>) : undefined;
}

/**
 * What a reader's right to `read` the subject is checked against: the
 * data, and a record's as it was before a deletion (the bin hides it from
 * everyone), so a deletion reaches who could read the record.
 */
export const readableAs = (
  definition: WebhookEvent,
  data: Record<string, unknown>,
) => (definition.record ? { ...data, deletedAt: null } : data);

/** The webhook events a provider of `forFeature()` carries: how the catalog finds them. */
export const WebhookEvents =
  DiscoveryService.createDecorator<readonly WebhookEvent<unknown>[]>();

/**
 * The reserved test event (`POST …/webhook-endpoints/{id}/test`): not in
 * the catalog, so subscribing to it is a 400; it reaches only the endpoint
 * it was sent to.
 */
export const TEST_EVENT_TYPE = 'webhook.test';
