import { z } from 'zod';

/** Where a transfer or bulk run is, as GET /v1/data/transfers and GET /v1/bulk tell it. */
export const JOB_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * A job's BullMQ state, as its person is told it; `ended`: its worker ended it
 * for being cancelled. One cancelled while it waits is over for them at once:
 * the worker that takes it later only ends it.
 */
export function jobStatusOf(
  state: string,
  cancelled: { asked?: boolean; ended: boolean },
): JobStatus {
  switch (state) {
    case 'completed':
    case 'failed':
      return cancelled.ended ? 'cancelled' : state;
    case 'active':
      return 'running';
    default:
      return cancelled.asked ? 'cancelled' : 'queued';
  }
}

/** The `?status=` of those lists: one of JOB_STATUSES (a 400 for anything else). */
export const jobStatusFilter = z
  .enum(JOB_STATUSES)
  .optional()
  .describe(
    'Only those in this state: queued (waiting for a worker), running, completed, failed or cancelled. Default: all.',
  );
