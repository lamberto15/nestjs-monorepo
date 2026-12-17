import { SetMetadata } from '@nestjs/common';

export const AGENT_EXCLUDE_METADATA = 'http:agent-exclude';

/**
 * Excludes a controller or route handler from the OpenAPI agent catalog
 * (`ApiCatalogService`) and refuses calls to it through `InternalApiInvoker`.
 *
 * Apply to streaming, binary, or security-sensitive routes that MCP clients
 * and the in-app AI assistant must never discover or invoke.
 */
export const AgentExclude = () => SetMetadata(AGENT_EXCLUDE_METADATA, true);
