import type { OutboxHandlerContext } from '@nestjs/outbox';
import { OnDomainEvent } from '../../core/outbox/events.js';
import type { WebhookCatalog } from '../webhooks/webhook-catalog.js';
import type { FeedService } from './feed.service.js';

/**
 * The feed's outbox consumer: one handler per public event of the webhooks
 * catalog, except an event addressed to one API client (`to`), which is
 * that client's alone. Custom code because those events are known only
 * once every module's `WebhooksModule.forFeature()` is loaded, and
 * `@OnDomainEvent()` marks a class's methods: the class is made here, at
 * instantiation, before the outbox looks for handlers (its onModuleInit).
 */
export function feedRelay(catalog: WebhookCatalog, feed: FeedService) {
  class FeedRelay {}
  for (const definition of catalog
    .all()
    .filter((each) => !each.to && each.feed !== false)) {
    const method = `feed ${definition.event.type}`;
    const descriptor: PropertyDescriptor = {
      value: (payload: unknown, ctx: OutboxHandlerContext) =>
        feed.record(definition, payload, ctx),
      writable: true,
      configurable: true,
    };
    OnDomainEvent(definition.event, { consumer: 'feed' })(
      FeedRelay.prototype,
      method,
      descriptor,
    );
    Object.defineProperty(FeedRelay.prototype, method, descriptor);
  }
  return new FeedRelay();
}
