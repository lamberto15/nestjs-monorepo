import { AgentFunction } from '@nestjs/ai';
import { Can } from '@nestjs/authorization';
import { Injectable } from '@nestjs/common';
import { SsoConnectionsService } from './sso-connections.service.js';
import { SsoDomainsService } from './sso-domains.service.js';
import { SsoPolicyService } from './sso-policy.service.js';
import { SsoPolicy } from './sso.policy.js';

/** Read-only SSO configuration tool for the in-app AI assistant. */
@Injectable()
export class SsoAgentTools {
  constructor(
    private readonly connections: SsoConnectionsService,
    private readonly domains: SsoDomainsService,
    private readonly policy: SsoPolicyService,
  ) {}

  @AgentFunction({
    name: 'list_sso_config',
    description:
      'Shows the tenant SSO configuration: OIDC/SAML connections (never client secrets), verified email domains, and enforcement policy (same permission as GET /v1/sso/*).',
  })
  @Can(SsoPolicy, 'manageSso')
  async listSsoConfig() {
    const [connections, domains, policy] = await Promise.all([
      this.connections.list(),
      this.domains.list(),
      this.policy.get(),
    ]);
    return { connections, domains, policy };
  }
}
