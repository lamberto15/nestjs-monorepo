import { Injectable } from '@nestjs/common';
import {
  PersonalData,
  type PersonalDataSection,
  type PersonalDataSubject,
} from '../personal-data/personal-data.js';
import { InvitationsRepository } from './invitations.repository.js';

/**
 * The invitations the person accepted, and those still pending to their
 * address: in their export. At the deletion the accepted ones stay (who
 * invited, what it granted) without the address and the name, and the
 * pending ones are withdrawn.
 */
@PersonalData({ name: 'invitations', scopes: ['tenant'] })
@Injectable()
export class InvitationsPersonalData implements PersonalDataSection {
  constructor(private readonly repository: InvitationsRepository) {}

  rows({ userId }: PersonalDataSubject) {
    return this.repository.ofPerson(userId);
  }

  async erase({ userId }: PersonalDataSubject) {
    await this.repository.eraseOfPerson(userId);
  }
}
