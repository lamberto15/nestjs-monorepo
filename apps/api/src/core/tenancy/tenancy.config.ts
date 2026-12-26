import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { choice, flag } from '../config/env.helpers.js';
import { readEnv } from '../config/env.js';

export const schema = z.object({
  /**
   * `multi`: many tenants. `single`: one, made at the first start, and no
   * other can be made. The wall and every `tenant_id` stay in both, so a switch
   * needs no data migration (docs/getting-started.md, "Choose the tenancy").
   */
  TENANCY: choice(['multi', 'single'], 'multi'),
  /**
   * `on`: a first start (no tenant, no user yet) makes the first tenant
   * (TENANCY=single's one) and the first administrator. The operator CLI
   * sets it `off` for itself: it never makes them, so `tenant:import` can
   * fill a database the app has not started on yet.
   */
  FIRST_START_SEED: flag('on'),
  /**
   * A query of a tenant table from work that never entered a scope (no
   * request, no Tenancy.run(), no job of a tenant): `empty` sees no row and
   * raises nothing, as with no tenant; `fail` refuses it with
   * TenantScopeMissingError, so a job or a listener that forgot its tenant
   * fails instead of finding nothing. Requests, and work in
   * Tenancy.run(null, …), are unchanged.
   */
  UNSCOPED_TENANT_READS: choice(['empty', 'fail'], 'empty'),
});

export const tenancyConfig = registerAs('tenancy', () => {
  const env = readEnv(schema);
  return {
    mode: env.TENANCY,
    seed: env.FIRST_START_SEED,
    unscopedReads: env.UNSCOPED_TENANT_READS,
  };
});
