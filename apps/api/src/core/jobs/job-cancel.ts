import { Job, type Worker } from 'bullmq';

/** The data of a job its person may cancel. */
export interface Cancellable {
  /** Cancelled: its worker, which asks `isCancelled()` at each batch, ends it. */
  cancelled?: true;
}

/** Marks a job that waits or runs; false when it has ended or is marked already. */
export async function cancelJob(job: Job<Cancellable>) {
  if (job.finishedOn || job.data.cancelled) return false;
  await job.updateData({ ...job.data, cancelled: true });
  return true;
}

/** Whether a job was cancelled since its worker took it up: the mark is on the job, which every process reads. */
export async function isCancelled(worker: Worker, id: string) {
  const job = await Job.fromId<Cancellable>(worker, id);
  return !!job?.data.cancelled;
}
