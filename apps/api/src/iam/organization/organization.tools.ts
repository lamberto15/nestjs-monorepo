import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { AccessPolicy } from '../access/access.policy.js';
import { OrganizationService } from './organization.service.js';

/** Read-only organizational units tool for the in-app AI assistant. */
@Injectable()
export class OrganizationAgentTools {
  constructor(private readonly units: OrganizationService) {}

  @AgentFunction({
    name: 'list_units',
    description:
      'Lists the tenant organizational unit hierarchy (divisions, departments, teams) with depth and parent ids (same permission as GET /v1/access/organizational-units).',
  })
  @Can(AccessPolicy, 'open')
  async listUnits() {
    return { items: await this.units.list() };
  }
}
