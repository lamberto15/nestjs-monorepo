import { DiscoveryService } from '@nestjs/core';

/**
 * Marks a provider as a readiness check of `GET /health`, under the given
 * name: the module that owns a dependency (the database, Redis) says how to
 * ask it, and the health controller finds the checks. The provider
 * implements `ReadinessIndicator`. With `roles`, it is asked only in
 * processes of those APP_ROLE values (a module's process role,
 * core/queues), and every other process is ready without it.
 */
export const ReadinessCheck = DiscoveryService.createDecorator<
  string | { name: string; roles: readonly string[] }
>();

export interface ReadinessIndicator {
  /** Resolves when the dependency answers; throws when it doesn't. */
  check(): Promise<void>;
}

/** The checks of a process of this APP_ROLE: every one without `roles`, and those whose `roles` name it. */
export function readinessChecks(discovery: DiscoveryService, role: string) {
  return discovery
    .getProviders({ metadataKey: ReadinessCheck.KEY })
    .flatMap((provider) => {
      const check = discovery.getMetadataByDecorator(ReadinessCheck, provider)!;
      const { name, roles } =
        typeof check === 'string' ? { name: check, roles: undefined } : check;
      return roles && !roles.includes(role)
        ? []
        : [{ name, indicator: provider.instance as ReadinessIndicator }];
    });
}
