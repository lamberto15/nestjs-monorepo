import {
  applyDecorators,
  type CanActivate,
  ForbiddenException,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import type { NodeRequest } from '@nestjs/platform-node';

export const AGENT_EXCLUDE_METADATA = 'http:agent-exclude';

/** Header stamped on every in-process agent call to prevent nested recursion. */
export const INTERNAL_AGENT_DEPTH_HEADER = 'x-internal-agent-depth';

/** The refusal of an agent's call to a route agents may not call. */
export const agentRouteRefused = (method: string, path: string) =>
  new ForbiddenException({
    code: 'api_route_not_allowed',
    message: `Endpoint ${method} ${path} is not available for agent invocation.`,
  });

/**
 * The catalog reads a call's path, the router picks its route: with a wildcard
 * or an optional part, an excluded route can pass there for an open neighbour.
 */
const refuseAgents: CanActivate = {
  canActivate(context) {
    const request = context.switchToHttp().getRequest<NodeRequest>();
    if (request.headers[INTERNAL_AGENT_DEPTH_HEADER] === undefined) return true;
    throw agentRouteRefused(request.method!, request.path);
  },
};

/**
 * Excludes a controller or route handler from the OpenAPI agent catalog
 * (`ApiCatalogService`) and refuses calls to it through `InternalApiInvoker`.
 *
 * Apply to streaming, binary, or security-sensitive routes that MCP clients
 * and the in-app AI assistant must never discover or invoke.
 */
export const AgentExclude = () =>
  applyDecorators(
    SetMetadata(AGENT_EXCLUDE_METADATA, true),
    UseGuards(refuseAgents),
  );
