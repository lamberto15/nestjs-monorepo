import { Policy } from '@nestjs/authorization';
import { manager } from '../../iam/access/access.policy.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal } from '../../iam/auth/principal.js';

/**
 * Who may read and set provider credentials: users holding
 * `ProviderCredential.read` or `.update`, never an API client, and never
 * someone acting as another person.
 */
@Policy()
export class ProviderCredentialPolicy {
  constructor(private readonly access: AccessService) {}

  async read(user: Principal | null) {
    return manager(user) && this.access.can(user, 'read', 'ProviderCredential');
  }

  async update(user: Principal | null) {
    return (
      manager(user) && this.access.can(user, 'update', 'ProviderCredential')
    );
  }
}
