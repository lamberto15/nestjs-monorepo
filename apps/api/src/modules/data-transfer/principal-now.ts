import { Injectable } from '@nestjs/common';
import type {
  RequestPrincipal,
  UserPrincipal,
} from '../../iam/auth/principal.js';
import { UsersRepository } from '../../iam/auth/users.repository.js';
import { DataTransferRepository } from './data-transfer.repository.js';

/**
 * A principal a job carries (data, possibly days old), as it is now in a
 * tenant: the user while their account and membership are active, the
 * client while it is; null otherwise. A transfer and a scheduled report run
 * only for one that still acts there. The `impersonator` it was started by
 * stays, for the audit log.
 */
@Injectable()
export class PrincipalNow {
  constructor(
    private readonly repository: DataTransferRepository,
    private readonly users: UsersRepository,
  ) {}

  async of(
    kind: string,
    id: string,
    tenantId: string,
    impersonator?: UserPrincipal['impersonator'],
  ): Promise<RequestPrincipal | null> {
    if (kind === 'user') {
      const user = await this.users.inTenant(id, tenantId);
      if (user?.tenantId !== tenantId) return null;
      return impersonator ? { ...user, impersonator } : user;
    }
    if (kind !== 'client') return null;
    const client = await this.repository.findClient(id);
    return client?.active
      ? { kind: 'client', id, name: client.name, tenantId }
      : null;
  }
}
