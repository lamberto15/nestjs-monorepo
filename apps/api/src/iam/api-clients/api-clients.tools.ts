import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { AccessPolicy } from '../access/access.policy.js';
import { ApiClientsService } from './api-clients.service.js';

/** Read-only API clients tool for the in-app AI assistant. */
@Injectable()
export class ApiClientsAgentTools {
  constructor(private readonly clients: ApiClientsService) {}

  @AgentFunction({
    name: 'list_api_clients',
    description:
      'Lists API clients in the current tenant with their roles and active status (never exposes API keys; same permission as GET /v1/access/clients).',
  })
  @Can(AccessPolicy, 'open')
  async listApiClients() {
    return { items: await this.clients.list() };
  }
}
