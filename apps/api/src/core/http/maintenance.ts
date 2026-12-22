import { SetMetadata } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';

/** The metadata key of AllowInMaintenance(). */
export const ALLOW_IN_MAINTENANCE = Symbol('allow-in-maintenance');

/**
 * Marks a route that keeps answering while the deployment is read-only or in
 * maintenance (modules/mode): health, signing in, the operators' routes.
 * Lives here, below the mode module, so the platform-value routes can carry
 * it; the sign-in routes of iam need it in core (see the integration notes).
 */
export const AllowInMaintenance = () => SetMetadata(ALLOW_IN_MAINTENANCE, true);

/**
 * Tells whether the deployment is in maintenance to what opens without a
 * route, and so meets no guard: a realtime connection. modules/realtime asks
 * it, without importing the module that decides (modules/mode).
 */
export interface MaintenanceSource {
  inMaintenance(): Promise<boolean>;
}

/** Marks the provider that implements MaintenanceSource (at most one). */
export const MaintenanceSource = DiscoveryService.createDecorator<void>();
