import { Policy } from '@nestjs/authorization';
import { manager, notImpersonated } from '../../iam/access/access.policy.js';
import { AccessService } from '../../iam/access/access.service.js';
import type { Principal } from '../../iam/auth/principal.js';
import { SettingsCatalog } from './settings.catalog.js';

/**
 * Who may read and change settings (@nestjs/authorization): users only,
 * never while impersonating; a setting with a `permission` of its own is
 * written by whoever holds that, API clients included.
 */
@Policy()
export class SettingsPolicy {
  constructor(
    private readonly access: AccessService,
    private readonly catalog: SettingsCatalog,
  ) {}

  async read(user: Principal | null) {
    return manager(user) && this.access.can(user, 'read', 'Setting');
  }

  async update(user: Principal | null) {
    return manager(user) && this.access.can(user, 'update', 'Setting');
  }

  /** Who may set and remove this setting's values, the platform's aside. */
  async write(user: Principal | null, key: string) {
    const permission = this.catalog.find(key)?.permission;
    if (!permission) return this.update(user);
    return (
      notImpersonated(user) &&
      // A setting is the whole tenant's: not for a client limited to one unit.
      !(await this.access.unitContext(user)).limitedToUnit &&
      this.access.can(user, permission.action, permission.subject)
    );
  }
}
