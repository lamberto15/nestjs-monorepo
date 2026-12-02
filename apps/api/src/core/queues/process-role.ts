import { DiscoveryService } from '@nestjs/core';

/**
 * Declares a process role (an APP_ROLE value) besides `all`, `api` and
 * `worker`, on a provider of the module whose work it runs: a connector's
 * loop, say, started where `queuesConfig.role` is the role. Such a process
 * runs no queue workers and no scheduled jobs; it starts with
 * `node dist/worker <role>`, which answers the worker's probes. An
 * APP_ROLE no module declares stops the start (QueueWorkers).
 */
export const ProcessRole = DiscoveryService.createDecorator<string>();
