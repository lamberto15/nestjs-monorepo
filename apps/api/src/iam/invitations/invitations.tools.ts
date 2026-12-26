import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { AccessPolicy } from '../access/access.policy.js';
import { InvitationsService } from './invitations.service.js';

/** Read-only invitations tool for the in-app AI assistant. */
@Injectable()
export class InvitationsAgentTools {
  constructor(private readonly invitations: InvitationsService) {}

  @AgentFunction({
    name: 'list_invitations',
    description:
      'Lists pending invitations in the current tenant (prepared or sent, never invitation tokens; same permission as GET /v1/access/invitations).',
  })
  @Can(AccessPolicy, 'manageUsers')
  async listInvitations() {
    return { items: await this.invitations.pending() };
  }
}
