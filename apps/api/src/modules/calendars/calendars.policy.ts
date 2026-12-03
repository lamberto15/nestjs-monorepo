import { Policy } from '@nestjs/authorization';
import { notImpersonated } from '../../iam/access/access.policy.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal } from '../../iam/auth/principal.js';

/** Who may create, change and delete business calendars: users (not impersonated) or API clients holding `Access.manageCalendars`. */
@Policy()
export class CalendarPolicy {
  constructor(private readonly access: AccessService) {}

  async manageCalendars(user: Principal | null) {
    return (
      notImpersonated(user) &&
      this.access.can(user, 'manageCalendars', 'Access')
    );
  }
}
