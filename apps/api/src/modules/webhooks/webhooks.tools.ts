import { AgentFunction } from '@nestjs/ai';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { UserPrincipal } from '../../iam/auth/principal.js';
import { WebhookPolicy } from './webhooks.policy.js';
import { WebhooksService } from './webhooks.service.js';

const listClientWebhooksInput = z.object({
  clientId: z
    .uuid()
    .describe(
      'The API client id whose webhook endpoints to inspect (from list_api_clients).',
    ),
});

/** Read-only webhook endpoints tool for the in-app AI assistant. */
@Injectable()
export class WebhooksAgentTools {
  constructor(private readonly webhooks: WebhooksService) {}

  @AgentFunction({
    name: 'list_client_webhooks',
    description:
      'Lists webhook endpoints configured for an API client (never exposes signing secrets; same permission as GET /v1/access/clients/{clientId}/webhook-endpoints).',
    inputSchema: listClientWebhooksInput,
  })
  @Can(WebhookPolicy, 'manageEndpoints')
  async listClientWebhooks(
    { clientId }: z.infer<typeof listClientWebhooksInput>,
    _context: unknown,
    @CurrentUser() user: UserPrincipal,
  ) {
    return this.webhooks.listEndpoints(
      await this.webhooks.delegated(user, clientId),
    );
  }
}
