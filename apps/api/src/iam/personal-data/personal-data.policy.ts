import { Policy } from '@nestjs/authorization';
import { notImpersonated } from '../access/access.policy.js';
import { AccessService } from '../access/access.service.js';
import type { Principal } from '../auth/principal.js';

/**
 * Who may erase what is held about someone who has no account:
 * `Access.eraseExternalSubjects`. An API client too, but never one limited
 * to a unit: the sections erase in the whole tenant.
 */
@Policy()
export class PersonalDataPolicy {
  constructor(private readonly access: AccessService) {}

  async eraseExternalSubjects(user: Principal | null) {
    return (
      notImpersonated(user) &&
      (await this.access.can(user, 'eraseExternalSubjects', 'Access')) &&
      !(await this.access.unitContext(user)).limitedToUnit
    );
  }
}
