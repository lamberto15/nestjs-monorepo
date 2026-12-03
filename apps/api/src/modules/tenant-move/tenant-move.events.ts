import { defineEvent } from '../../core/outbox/events.js';

/** A tenant arrived on this server (`tenant:import`), once: a rerun publishes nothing. Published outside any tenant, as `tenant.purged` is. */
export const tenantImported = defineEvent<{
  tenantId: string;
  slug: string;
}>('tenant.imported');
