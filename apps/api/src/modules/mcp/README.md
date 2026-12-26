# MCP server

Lets an AI agent act in the app over the Model Context Protocol (MCP). The agent acts as one API client or user, with exactly its permissions.

## What it does

- **One endpoint,** `POST /v1/mcp`, over Streamable HTTP, built on `@nestjs/mcp`.
- **Stateless.** There is no session: every message is its own request.
- **Protocol revisions** 2025 and 2026-07-28 are served.
- **Tools reach the whole API.** Agents can search its endpoints and call them.
- **No tool is looser than its route.** Permissions, field permissions, hooks, audit entries and events apply as over HTTP.
- **A route like every other:** rate limit, tenant, MFA enrollment, onboarding, "SSO required", break-glass, deployment mode and usage metering apply.
- **Every tool is listed to everyone.** A call you may not make is a tool error.

## Connect an agent

1. Make an API client with the roles the agent may use (`POST /v1/access/clients`, [API clients](../../iam/api-clients/README.md)).
2. Copy its key. It is shown once.
3. Point the client at `https://<host>/v1/mcp` with `Authorization: Bearer <key>`.

Claude Code:

```bash
claude mcp add --transport http app https://<host>/v1/mcp --header "Authorization: Bearer <key>"
```

MCP Inspector (`npx @modelcontextprotocol/inspector`): transport Streamable HTTP, URL `http://localhost:3000/v1/mcp`, header `Authorization: Bearer <key>`.

A user's access token works the same way, as that user in the token's tenant. The session cookie does not.

## Use it

A record gets five tools of its own from the generator:

```bash
pnpm feature:add invoices --addons mcp
```

Or by hand:

```ts
import { McpModule } from '../../modules/mcp/mcp.module.js';

// In the feature module's imports:
McpModule.forRecord(INVOICE);
```

Write any other tool in the module that owns the logic, on a provider of its own:

```ts
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { type McpContext, Tool } from '@nestjs/mcp';
import { McpTools } from '../../modules/mcp/mcp-tools.js';

@McpTools()
@Injectable()
export class InvoiceTools {
  constructor(private readonly invoices: InvoicesService) {}

  @Tool({
    name: 'invoices_send',
    description: 'Sends an invoice to its customer by email.',
    inputSchema: z.object({ id: z.uuid() }),
  })
  @Can(InvoicePolicy, 'send')
  send(
    { id }: { id: string },
    _context: McpContext,
    @CurrentUser() user: RequestPrincipal,
  ) {
    return this.invoices.send(user, id);
  }
}
```

- The class needs `@McpTools()`, so errors read as API problems.
- Each tool needs `@Can(Policy, 'ability')`, or `@Can.Anyone()` and a check in the method.
- Set `annotations: { readOnlyHint: true }` only on a tool that changes nothing. Read-only mode lets it run.
- The app does not start with a tool that lacks a check or `@McpTools()`. Nor with a read-only one whose `@Can()` asks to create, update, delete or restore.
- Write the description for the model: what the tool does, when to use it, what changes.
- The same method can also be an agent function of `@nestjs/ai`, with `@AgentFunction()` added.

## Tools

Tools of the app:

| Tool | Arguments | Does |
| --- | --- | --- |
| `whoami` | none | Who you act as, the tenant and your permissions. |
| `search_api` | `query?`, `tag?`, `method?`, `limit?` | Finds API endpoints. `limit` up to 40, default 20. |
| `describe_api` | `method`, `path` | An endpoint's parameters, query and body schemas, and `If-Match` / `Idempotency-Key` support. |
| `call_api` | `path`, `query?` | Calls any listed `GET`. |
| `mutate_api` | `method`, `path`, `query?`, `body?`, `ifMatch?`, `idempotencyKey?` | Calls any listed `POST`, `PUT`, `PATCH` or `DELETE`. |
| `describe_list` | `subject` | A list's fields, filters, operators, sorts and views. |
| `search` | `q`, `subject?`, `limit?` | The global search. `limit` up to 50, default 20. |

A new module or generated feature is reachable through `search_api` with no code of its own.

Tools of each record with `McpModule.forRecord()`, where `<path>` is its route path (`invoices`):

| Tool | Arguments | Does |
| --- | --- | --- |
| `<path>_list` | the list route's query parameters | Filters, `filter` (JSON), `q`, `sort`, `limit`, `cursor`, `fields`, `deleted`. |
| `<path>_get` | `id` | Answers `{ etag, record }`. |
| `<path>_create` | the record's fields, `idempotencyKey?` | Answers `{ etag, record }`. |
| `<path>_update` | `id`, `changes`, `ifMatch?` | Answers `{ etag, record }`. |
| `<path>_delete` | `id`, `ifMatch?` | Deletes. A record with a recycle bin goes there. |

- `etag` is the one the route sends. Pass it as `ifMatch`. A stale one is 412 `precondition_failed`; without `ifMatch` the change goes ahead.
- `_create` takes an `idempotencyKey` when `POST` takes an `Idempotency-Key`, and requires it when `POST` does.
  - A retry with the key answers the record first created, as it is now.
  - The key with other arguments is 422 `IDEMPOTENCY_KEY_REUSED`. A call still running is 409 `IDEMPOTENCY_KEY_IN_USE`.
  - A refused call frees the key. Keys are per caller.
- The write arguments are the feature's own schemas, add-on keys included.

## Errors

A failed call is a tool result with `isError: true`. Its text and `structuredContent` are the API's problem: `{ status, code, message, errors? }`, with the same `code` as over HTTP. Arguments the tool's schema refuses come back as text (`Input validation error: …`).

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/mcp` | A bearer: API key or user token | One JSON-RPC message. |

It refuses:

- 401 `mcp_bearer_required`: a session cookie is sent, alone or with a bearer.
- 400 `mcp_batch_refused`: a JSON-RPC batch.
- 403: a page of another site (`Origin`), or a `Break-Glass` request.
- 503 `maintenance`: the app is in maintenance.
- 405: `GET` and `DELETE`.

In read-only mode the endpoint answers. A tool that declares `readOnlyHint` runs; any other is refused (503 `read_only`).

## Limits

- No resources, no prompts, no per-caller tool lists, no stdio transport.
- `call_api` and `mutate_api` cut a response over 32,000 characters and mark it `truncated`.
- Agents can't find or call these endpoints:
  - MCP itself and `/v1/ai`.
  - `/v1/auth`, except the reads `me`, `tenants`, `sessions` and `methods`.
  - Break-glass, account deletion and the avatar upload.
  - Health checks, the API document and `/.well-known`.
  - Routes marked `@AgentExclude()` or `@ApiExcludeEndpoint()`.
- An API client's MCP message counts as `POST /v1/mcp` in usage. The route a tool calls counts too, so such a call takes two of a daily quota.

## How it works

The session cookie is refused because a browser sends it on its own. A page of another site could then act as the user (CSRF). Each tool call runs through the global guards again, as an `'mcp'` call, and `@Can()` on the tool decides it.

## Remove it

`pnpm module:remove mcp` is a dry run; `--apply` does it. Nothing has to go first. See [removing a module](../../../../../docs/removing-a-module.md).
