import { Injectable } from '@nestjs/common';
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../personal-data/personal-data.js';
import { SsoAccountsRepository } from './sso-accounts.repository.js';

/**
 * Who the person is at the tenant's identity providers: in their export,
 * deleted with their account. Their SSO exemption and what SCIM said of them
 * go with the membership (cascade).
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
