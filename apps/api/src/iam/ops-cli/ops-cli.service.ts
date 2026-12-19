import { Injectable } from '@nestjs/common';
import { Tenancy } from '../../core/tenancy/tenancy.service.js';
import type { Tenant } from '../../core/tenancy/tenancy.tables.js';
import { normalizeEmail } from '../auth/users.repository.js';
import { OpsCliRepository } from './ops-cli.repository.js';
import { CliError } from './plan.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Something@something.something, no whitespace, one `@`; linear time. */
const EMAIL = /^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/;

/**
 * The tenant and the account an operator's command names, as every
 * module's commands find them: by id or slug, by address, read in no
 * tenant (tenants and accounts are global); a CliError when there is none.
 */
@Injectable()
export class OpsCliService {
  constructor(
    private readonly repository: OpsCliRepository,
    private readonly tenancy: Tenancy,
  ) {}

  /** An address as typed, normalised and checked. */
  email(input: string) {
    const email = normalizeEmail(input);
    if (!EMAIL.test(email)) {
      throw new CliError(`"${input}" is not an email address.`);
    }
    return email;
  }

  /** A tenant by id or slug. */
  async tenant(ref: string): Promise<Tenant> {
    const found = await this.tenancy.run(null, () =>
      this.repository.tenant(UUID.test(ref) ? { id: ref } : { slug: ref }),
    );
    if (!found) {
      throw new CliError(`No tenant "${ref}": see tenant:list.`);
    }
    return found;
  }

  /** An account by address (normalised and checked). */
  async userByEmail(input: string) {
    const email = this.email(input);
    const user = await this.tenancy.run(null, () =>
      this.repository.account(email),
    );
    if (!user) {
      throw new CliError(`No account ${email}.`);
    }
    return { ...user, email };
  }

  /** Every tenant's id, active or not. */
  tenantIds() {
    return this.tenancy.run(null, () => this.repository.tenantIds());
  }
}
