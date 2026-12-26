import { Injectable } from '@nestjs/common';
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../personal-data/personal-data.js';
import { ScimUsersRepository } from './scim/scim-users.repository.js';
import { SsoAccountsRepository } from './sso-accounts.repository.js';

/**
 * Who the person is at the tenant's identity providers: in their export,
 * deleted with their account. Their SSO exemption goes with the membership
 * (cascade).
 */
@PersonalData({ name: 'sso-identities', scopes: ['tenant'] })
@Injectable()
export class SsoPersonalData implements PersonalDataSection {
  constructor(private readonly repository: SsoAccountsRepository) {}

  rows({ userId }: PersonalDataSubject) {
    return this.repository.identitiesOf(userId);
  }

  async erase({ userId }: PersonalDataSubject) {
    await this.repository.deleteIdentitiesOf(userId);
  }
}

/**
 * What the tenant's directory (SCIM) said of the person, for their export.
 * Nothing to erase: it goes with the membership (cascade).
 */
@PersonalData({ name: 'directory-profile', scopes: ['tenant'] })
@Injectable()
export class ScimPersonalData implements PersonalDataSection {
  constructor(private readonly repository: ScimUsersRepository) {}

  rows({ userId }: PersonalDataSubject) {
    return this.repository.profileOf(userId);
  }
}
