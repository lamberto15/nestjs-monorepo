import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { integer, optional, withDefault } from '../config/env.helpers.js';
import { readEnv } from '../config/env.js';

export const schema = z.object({
  /**
   * On SIGTERM, how long (ms) readiness answers 503 before the app closes,
   * so the load balancer stops sending requests first. Keep it above the
   * balancer's health-check interval times its unhealthy threshold.
   */
  SHUTDOWN_DRAIN_MS: integer(5000, { min: 0, max: 120_000 }),
  /**
   * Port for the worker's health probe server (`/health/live`, `/health/ready`).
   * Unset: falls back to `PORT`. Set a distinct port when the API and a worker
   * share one host and environment so a worker can never bind the API's port
   * during a restart.
   */
  WORKER_HEALTH_PORT: optional().transform((value, ctx) => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      ctx.addIssue({
        code: 'custom',
        message: 'An integer between 1 and 65535.',
      });
      return z.NEVER;
    }
    return parsed;
  }),
  /**
   * Interface address the worker's health probe server binds to. Defaults to
   * loopback (`127.0.0.1`) so probes are not exposed externally; set `0.0.0.0`
   * when an external orchestrator (e.g. Kubernetes kubelet) probes the pod IP.
   */
  WORKER_HEALTH_HOST: withDefault('127.0.0.1'),
});

export const healthConfig = registerAs('health', () => {
  const env = readEnv(schema);
  return {
    shutdownDrainMs: env.SHUTDOWN_DRAIN_MS,
    workerPort: env.WORKER_HEALTH_PORT,
    workerHost: env.WORKER_HEALTH_HOST,
  };
});
