import { DiscoveryService } from '@nestjs/core';

/** An active legal hold: a subject (`User` for a person) and one record, or null for all of them. */
export interface AuditHold {
  subject: string;
  recordId: string | null;
}

/**
 * What the retention job keeps, without importing the module that knows
 * (iam/holds, which records through this one): that module marks a
 * provider with `@AuditHoldSource()`. Absent, no entry is held.
 */
export interface AuditHolds {
  /** The current tenant's active holds. */
  activeHolds(): Promise<AuditHold[]>;
}

/** Marks the provider that implements AuditHolds (at most one). */
export const AuditHoldSource = DiscoveryService.createDecorator<void>();
