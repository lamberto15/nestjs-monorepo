import { z } from 'zod';

/** Where a transfer or bulk run is, as GET /v1/data/transfers and GET /v1/bulk tell it (only a transfer can be cancelled). */
export const JOB_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const;

/** The `?status=` of those lists: one of JOB_STATUSES (a 400 for anything else). */
export const jobStatusFilter = z
  .enum(JOB_STATUSES)
  .optional()
  .describe(
    'Only those in this state: queued (waiting for a worker), running, completed, failed or cancelled (exports and imports). Default: all.',
  );
