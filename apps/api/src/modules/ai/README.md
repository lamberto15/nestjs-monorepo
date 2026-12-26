# AI helper

A language model answers about a record (summarize it, classify it) with a structured answer. An in-app assistant chats with each user and may only do what that user may do.

## What it does

- **Off by default, twice.** Nothing is sent anywhere while `AI_PROVIDER=off`. With a provider set, each tenant stays off until an administrator sets `ai.enabled`.
- **Summarize or classify** a record. The request answers at once, and a worker asks the model.
- **The model sees only what the requester may see.** Field-level access applies to the record's fields.
- **Chat assistant** with streamed replies and saved conversation threads.
- **Nothing is changed without approval.** The assistant proposes a write. It runs only when the user approves it.
- **Daily token quota** per tenant.
- **Providers:** `anthropic`, `openai`, `google` and `openai-compatible` (Ollama, OpenRouter, LiteLLM, vLLM), through `@nestjs/ai` and the Vercel AI SDK.

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons ai
```

Or add it to a feature module:

```ts
import { AiModule } from '../../modules/ai/ai.module.js';

imports: [AiModule.forRecord(INVOICE)],
```

A request names the record by its collection path (`source`):

```http
POST /v1/ai/runs
Content-Type: application/json

{ "source": "invoices", "recordId": "0198c0de-0000-7000-8000-000000000000", "task": "summarize" }
```

The answer is `202 { "id": "…", "status": "queued" }`. Read the run at `GET /v1/ai/runs/{id}`, or wait for the realtime event `ai.ready` or `ai.failed`. `GET /v1/features` reports `ai`: whether a provider is configured.

`forRecord()` also gives the assistant tools for the record: `<path>_list`, `<path>_get`, `<path>_propose_create`, `<path>_propose_update` and `<path>_propose_delete`.

## The assistant

- **Tools run as the caller**, inside their tenant, with `@Can()` policies and row-level security.
- **Every `@AgentFunction()` in the app is a tool.** Startup fails when one has no `@Can()` or `@Can.Anyone()`. It also fails when one asks for a write ability without `@AiWriteProposal()`.
- **Most JSON routes are reachable.** Left out: MCP, the assistant's own, most of sign-in, health, routes marked `@AgentExclude()`, and those that take or give files. The assistant finds routes with `search_api` and `describe_api`, reads with `call_api` and proposes writes with `propose_api_call`. New modules and features need no `*.tools.ts` for this.
- **Built-in proposals** cover settings, invitations and roles (`propose_update_setting`, `propose_invite_user`, `propose_create_role`). Approving one calls its route, so every guard of the route applies.
- **A proposal expires after 15 minutes.** Permissions are checked again when it runs.
- **An approval runs once.** An approved `POST` without an `Idempotency-Key` carries the action's id as its key.
- **The approval card in the web app** shows the stored call in full: method, path and every value. The model's own title comes last and is marked as the model's, because a model can be talked into a misleading one.
- **Approve all** approves the pending cards of one answer one after another. Each keeps its own result.
- **A secret in a route's answer** (a new API key) goes only to the approver, in that response. It is not stored.

A write, from proposal to approval:

```mermaid
sequenceDiagram
    actor P as Person
    participant A as Assistant
    participant S as AI actions
    P->>A: asks for a change
    A->>S: propose (stored as pending)
    A-->>P: approval card
    alt approves
        P->>S: approve
        Note over S: claim once, check rights, run
        S-->>P: executed or failed
    else denies
        P->>S: deny
        S-->>P: denied
    end
```

## Routes

Every route needs a signed-in caller.

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/ai/runs` | whoever may read the record; 20 a minute per user | `{ source, recordId, task }`, task `summarize` or `classify`. 202. 403 `ai_disabled`, 404 (unknown source, unreadable record), 409 `ai_pending`, 429 `ai_quota_exceeded`, 503 `ai_unavailable` |
| `GET /v1/ai/runs/{id}` | the requester only | `status`, `model`, `promptVersion`, `inputTokens`, `outputTokens`, `cachedInputTokens`, `cached`, `error`, `errorCode`, `output` |
| `GET /v1/ai/usage` | any caller | the provider, the `default` and `cheap` model ids, `maxFileBytes`, today's `ai.tokensPerDay` use and reset time |
| `POST /v1/ai/chat` | 20 a minute per user | the streamed reply (below). 403, 404 (thread), 413, 429, 503 |
| `GET /v1/ai/threads` | your own | your threads, most recently active first |
| `POST /v1/ai/threads` | 30 a minute per user | a new thread (201). 403 `ai_disabled`, 503 `ai_unavailable` |
| `GET /v1/ai/threads/{id}` | your own | the thread and its messages |
| `PATCH /v1/ai/threads/{id}` | your own | rename it |
| `POST /v1/ai/threads/{id}/rewind` | your own | `{ messageId }`: removes every message after it |
| `DELETE /v1/ai/threads/{id}` | your own | deletes it and its messages |
| `GET /v1/ai/actions/{id}` | your own | a proposal and its status |
| `POST /v1/ai/actions/{id}/approve` | your own; 30 a minute | runs it. 409 `ai_action_decided`, 410 `ai_action_expired` |
| `POST /v1/ai/actions/{id}/deny` | your own | refuses it, nothing changes. 409 `ai_action_decided`, 410 `ai_action_expired` |

A 429 `ai_quota_exceeded` carries `quota` and `retryAfter`, as in [quotas](../quotas/README.md).

## Chat requests

`POST /v1/ai/chat` takes `{ threadId?, model?, messages }` and answers `200 text/event-stream` (the AI SDK UI message stream).

- `model` is `default` or `cheap`.
- A user turn takes up to 3 files: images, PDF, plain text, CSV, Markdown or JSON, as base64 data URLs. They weigh 4 MB at most in all (400). A larger request body is a 413 `payload_too_large`.
- With `threadId`, the server loads the stored history. It saves your message and the reply before the stream closes. Without it, the call is stateless.
- File contents are not stored in the thread, only the name and type.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `AI_PROVIDER` | `off` | `off`, `anthropic`, `openai`, `google` or `openai-compatible`. |
| `AI_API_KEY` | none | The provider's key. Required for `anthropic`, `openai` and `google`. `AI_API_KEY_FILE` may name a file instead. |
| `AI_BASE_URL` | none | Endpoint override. Required for `openai-compatible`. A bare host gets the version path added. |
| `AI_MODEL` | the provider's pinned model | The `default` model. Required for `openai-compatible`. |
| `AI_MODEL_CHEAP` | the provider's pinned cheap model | The `cheap` model. With `openai-compatible`, `AI_MODEL`. |
| `AI_TIMEOUT_MS` | `60000` | Time one model call may take (at most 120000). |
| `AI_MAX_OUTPUT_TOKENS` | `4096` | Most tokens of one answer, reasoning included. |
| `AI_ATTEMPTS` | `2` | Tries of a background run. |
| `AI_CACHE_TTL_SECONDS` | `3600` | Time an identical background prompt is answered from Redis. `0`: never. |
| `AI_RUN_RETENTION_DAYS` | `400` | Ended runs older than this are deleted. |
| `AI_THREAD_RETENTION_DAYS` | `90` | Inactive threads and old proposals are deleted. |

The app refuses to start when a provider is set without its key, or `openai-compatible` without URL and model.

Settings an administrator changes at runtime:

| Setting | Does |
| --- | --- |
| `ai.enabled` | Turns the helper on for the tenant. Operators switch it off for every tenant with an enforced platform value (`PUT /v1/settings/ai.enabled/platform`). |

## Limits

- **Run output is kept for one hour.** After that, `output` is null. Ask again.
- **One open run** per requester, record and task.
- **The quota is `ai.tokensPerDay`** ([quotas](../quotas/README.md)): 500 000 a day per tenant by default. Operators change it per tenant or plan.
- **Cached input tokens count at 0.1x.** Other tokens count at 1x.
- **The quota is checked when you ask and counted when it ends**, so the last request may pass the limit.
- **A chat cut short still counts.** The client leaving or the model breaking off leaves finished steps at the provider's count. The unfinished step is estimated (about one token per 4 bytes, `estimated: true` in the audit entry).
- **A run fails for good** with `errorCode` `principalGone`, `recordGone`, `invalid`, `disabled`, `rejected` or `unavailable`. An answer in the wrong shape is not retried, because it would be paid twice.
- **A long thread** sends about the last 50 messages to the model.
- **One answer** takes at most 6 model steps.

## Privacy and audit

- Audit entries: `ai.requested`, `ai.completed`, `ai.failed`, `ai.chat` (model, token and tool counts), `ai.threadRewound`, `ai.threadDeleted`, `ai.actionApproved`, `ai.actionDenied`, `ai.actionFailed`. None holds prompt or reply text.
- A run (`ai_runs`) is the usage record. It holds no prompt and no output.
- `prompt`, `systemPrompt`, `completion` and `messages` are redacted from logs.
- Runs, threads, messages and proposals are in a person's data export (`ai`). When the account is erased, threads, messages and proposals are deleted. Runs stay, under no name.

## How it works

- A worker (queue `ai`, two at once) checks the requester and the opt-in again. Switched off meanwhile, the run fails `disabled`, and the record is not read.
- The record goes to the model as data between tags, with the task's JSON Schema. The answer is validated again.
- A task is added in `ai.tasks.ts`, with a version, a tier, a prompt and a schema.
- With `anthropic`, prompt caching is turned on. OpenAI and Google cache prefixes on their own.
- A nightly job (04:50 UTC, one instance) deletes what is past its retention. Queued and running runs stay.

## Remove it

`pnpm module:remove ai` is a dry run, and `--apply` does it. No other module uses it. Its tables stay ([removing a module](../../../../../docs/removing-a-module.md)).
