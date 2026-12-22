# modules/ai

Asks a language model about a record (summarize it, classify it) with a
structured answer, and provides a streaming, permission-aware in-app AI
assistant (`POST /v1/ai/chat`). Built on `@nestjs/ai` over swappable Vercel AI
SDK providers (`anthropic`, `openai`, `google`, `openai-compatible`). Off while
`AI_PROVIDER=off`, then off for a tenant until an administrator sets
`ai.enabled` (operators can force it off for every tenant with an enforced
platform value). Tests use `FakeModel` (`@nestjs/ai/testing`), never the
network.

## In a record's module

```ts
imports: [AiModule.forRecord(NOTE)];
```

The request names the record by its collection path (`source: 'notes'`).

## Routes

- `POST /v1/ai/runs { source, recordId, task }`: 202 `{ id, status: 'queued' }`.
  `task` is `summarize` or `classify`. Whoever may read the record; 20 a
  minute per user. 403 `ai_disabled`, 404 (unknown source, unreadable
  record), 409 `ai_pending`, 429 `ai_quota_exceeded` (with `quota` and
  `retryAfter`, as modules/quotas), 503 `ai_unavailable`.
- `GET /v1/ai/runs/{id}`: the run (`status`, `model`, `promptVersion`,
  `inputTokens`, `outputTokens`, `cachedInputTokens`, `cached`, `error`,
  `errorCode`, `output` for an hour after the run finished, null after that);
  only its requester.
- `GET /v1/ai/usage`: returns the configured provider, `default` / `cheap`
  model IDs, what the files of a chat message may weigh (`maxFileBytes`), and
  the active tenant's daily `ai.tokensPerDay` usage and reset timestamp.
- `POST /v1/ai/chat { threadId?, model?, messages }`: 200 `text/event-stream`
  (AI SDK UI message stream) for the in-app assistant. Accepts `model`
  (`default` or `cheap`) and up to 3 validated `file` attachments per user turn
  (images, PDF, plain text, CSV, Markdown, JSON; raw base64 data URLs are
  stripped on persistence). They may weigh 4 MB in all: more is a 400, or a 413
  `payload_too_large` when the request passes the limit this route has for its
  body. When `threadId` is set, the server loads the thread's stored history
  from Postgres (`ai_threads`/`ai_messages`) and atomically saves the user
  message and canonical assistant `UIMessage` parts before closing the stream;
  omit `threadId` for a stateless call. Audited as
  `ai.chat` with token and tool counts only (no prompt or reply text in
  `audit_log`), and metered against `ai.tokensPerDay`. Every discovered
  `@AgentFunction()` runs as the caller inside their tenant (`@Can()` and RLS
  enforced); `AiToolChecks` refuses startup if any agent function lacks a
  permission check or requires a write ability without `@AiWriteProposal()`.
- `GET /v1/ai/threads`, `POST /v1/ai/threads`, `GET /v1/ai/threads/{id}`,
  `PATCH /v1/ai/threads/{id}`, `POST /v1/ai/threads/{id}/rewind`,
  `DELETE /v1/ai/threads/{id}`: manage and rewind the caller's own persisted
  assistant conversation threads inside the active tenant.
- `GET /v1/ai/actions/{id}`, `POST /v1/ai/actions/{id}/approve`,
  `POST /v1/ai/actions/{id}/deny`: human-in-the-loop approval for write
  proposals (`propose_update_setting`, `propose_invite_user`,
  `propose_create_role`, `<path>_propose_create`/`_update`/`_delete`, and
  `propose_api_call` for any OpenAPI-cataloged `POST`/`PUT`/`PATCH`/`DELETE`
  route alongside `search_api`/`describe_api`/`call_api`). The setting,
  invitation and role proposals are calls of their routes
  (`PUT /v1/settings/{key}`, `POST /v1/access/users`, `POST /v1/access/roles`),
  so every guard and rule of the route applies when approved. Future modules and
  generated features are automatically covered without writing custom
  `*.tools.ts`. Proposals expire after 15 minutes, never mutate data until
  explicitly approved via HTTP, and re-verify live caller permissions at
  execution time. An approved `POST` the model sent without an
  `Idempotency-Key` carries the action's id as its key: an approval runs once.
  The web app's card shows the stored call in full (method, path, every value);
  the title the model gave it comes last, named as the model's: a model can be
  talked into a title that says something else. **Approve all** approves the
  pending cards of one answer one after another, each as its own approval with
  its own result. Threads, messages, and proposals are included in
  personal-data exports (`ai`) and permanently deleted on account erasure or
  after `AI_THREAD_RETENTION_DAYS`.

A worker (queue `ai`) checks the requester again and whether the helper is
still on for them (switched off since, by the tenant or the operators, the run
fails `disabled` at once, the record unread and nothing sent), reads the
record as they may read it (field-level access applied), asks the model with
the task's Zod schema and validates the answer itself. The requester hears
`ai.ready` or `ai.failed` over realtime. Audited: `ai.requested`,
`ai.completed`, `ai.failed`. `ai_runs` is a usage record: no prompt, no output;
a person's runs are in their data export (`ai`) and stay, asked by nobody, when
their account is deleted. `GET /v1/features` reports `ai` (whether a provider
is configured).

## Quota, prompt caching, and cache

Tokens count against the quota `ai.tokensPerDay` (modules/quotas, default
500 000 a day per tenant; operators change it per tenant or plan): uncached
input and output tokens count at 1x while prompt-cache reads
(`cachedInputTokens`) count at 0.1x to reflect provider caching discounts. Checked
when a run or chat turn is asked for, counted when it ends. A chat that ends
early (its client leaves, the model breaks off) counts too: the steps it
finished as the provider reported them, the one cut short by an estimate, about
a token for 4 bytes (`estimated: true` in its audit entry). An identical
background-run prompt is answered from Redis for `AI_CACHE_TTL_SECONDS` (no
tokens). When `AI_PROVIDER=anthropic`, ephemeral prompt caching
(`cacheControl: { type: 'ephemeral' }`) is enabled in `providerOptions` so
repeated system instructions and tool schemas hit Anthropic's prompt cache;
OpenAI and Gemini cache prefixes automatically.

## Variables (`ai.config.ts`)

`AI_PROVIDER` (`off`, `anthropic`, `openai`, `google`, `openai-compatible`),
`AI_API_KEY` (required for hosted providers; optional for local
`openai-compatible`), `AI_BASE_URL` (optional proxy/host override; required for
`openai-compatible`), `AI_MODEL` and `AI_MODEL_CHEAP` (pinned defaults per
hosted provider; `AI_MODEL` required for `openai-compatible`), `AI_TIMEOUT_MS`,
`AI_MAX_OUTPUT_TOKENS`, `AI_ATTEMPTS`, `AI_CACHE_TTL_SECONDS`,
`AI_RUN_RETENTION_DAYS` (400, as the audit log: a run is the usage record),
`AI_THREAD_RETENTION_DAYS` (90, for inactive assistant threads).
`AiRunRetentionJob` deletes ended runs (`completed`, `failed`) and inactive
assistant threads older than their retention windows every night at 04:50 UTC,
on one instance, across tenants; a queued or running run stays.

Prompts, messages, and completions are declared to log redaction. A task is
added in `ai.tasks.ts` with its version, tier, prompt and schema.

Add-on: `pnpm feature:add --addons ai` ([adding-a-feature](../../../../../docs/adding-a-feature.md), `ai.addon.js`): summarize or classify a record with a language model.

Remove: `pnpm module:remove ai` ([removing-a-module](../../../../../docs/removing-a-module.md)).
