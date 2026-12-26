# @nestjs-monorepo/api-client

The typed client of this API, for web apps, mobile apps and scripts:

- **REST**: [openapi-fetch](https://openapi-ts.dev/openapi-fetch/) on types
  generated from the API's OpenAPI document (`src/schema.ts`, from
  `openapi.json`). Paths, parameters, bodies and answers are checked by
  TypeScript; nothing is generated at runtime.
- **Realtime**: socket.io (`/realtime`) with every event the API pushes typed.

No NestJS in it: it builds on its own (`pnpm --filter
@nestjs-monorepo/api-client build`, to `dist/`; `pnpm build` builds
it before whatever depends on it). `socket.io-client` is a peer dependency,
needed only for `createRealtime()`.

An app of this repository uses it through the workspace, unpublished:
`"@nestjs-monorepo/api-client": "workspace:*"` in its package.json.

## Keeping it current

`openapi.json`, `src/schema.ts` and `src/realtime-events.ts` are generated and
committed: the contract. From the root, `pnpm client:generate` builds the API,
dumps its document into `openapi.json` (`pnpm openapi:dump`) and generates the
rest; `pnpm client:check` runs it and fails when `packages/api-client` then
differs from what is committed (`git diff --exit-code`). The package's own
script, without the API:

```bash
pnpm --filter @nestjs-monorepo/api-client generate                        # openapi.json -> src/schema.ts, src/realtime-events.ts
pnpm --filter @nestjs-monorepo/api-client generate --from <file-or-url>   # first take the document from a file or a running API's /api-json
pnpm --filter @nestjs-monorepo/api-client generate --check [--from ...]   # fails when they are stale
```

The document is what the API's `buildOpenApiDocument` (`apps/api/src/core/http/openapi.ts`)
returns, the one `/api-json` serves.

## Versions

It isn't published to npm.

## What the client does for you

| Convention ([api-conventions](../../docs/api-conventions.md)) | The client                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credentials                                                   | `credentials: 'include'` (session cookie), `{ apiKey }` or `{ token }` (`Authorization: Bearer`; a function for a token that renews)                                                                                                                                |
| Languages                                                     | `language` → `Accept-Language` (after the user's saved one), `lang` → `X-Lang` (before it)                                                                                                                                                                          |
| Idempotency                                                   | every `POST` without an `Idempotency-Key` gets a fresh `crypto.randomUUID()` (routes that don't take one ignore it); the types make the header optional. A `POST` that got no answer (the connection dropped, a timeout, a 5xx) keeps its key for an hour, or until a `PUT`, `PATCH` or `DELETE` on the same kind of record: call it again and the API runs it once. Not one that sends a form with files: pass the same key yourself, `params: { header: { 'Idempotency-Key': key } }` |
| Errors (RFC 9457)                                             | an answer that isn't 2xx or 304 is **thrown** as `ApiError { status, code, detail, errors?, requestId, problem }`; `error` of openapi-fetch's `{ data, error }` is never set. `unwrap(call)` gives the data                                                         |
| Cursor pagination                                             | `api.pages(path, query)` and `api.items(path, query)`: async iterators that follow `nextCursor`                                                                                                                                                                     |
| ETags                                                         | `etagOf(result)`; send it as `If-Match` on `PATCH`/`DELETE` (412 `precondition_failed` when it changed) or `If-None-Match` on a `GET`: `notModified(result)` is true on 304                                                                                         |
| Filters                                                       | the flat ones (`status.in`, `title.contains`…) are typed query parameters; `filterParam({ and: [...] })` makes `?filter=`, `sortParam('-createdAt')` `?sort=`                                                                                                       |

Node 20+ and every current browser have `fetch` and `crypto.randomUUID`;
React Native needs a `randomUUID` polyfill or `idempotencyKey: () => …`.

## A browser app (session cookie)

```ts
import {
  createApiClient,
  createRealtime,
  etagOf,
  isApiError,
  unwrap,
} from '@nestjs-monorepo/api-client';

const api = createApiClient({
  baseUrl: 'https://api.example.com',
  credentials: 'include', // its origin must be in the API's CORS_ORIGINS
  language: navigator.language,
});

await api.POST('/v1/auth/sign-in', { body: { email, password } });
try {
  const note = await unwrap(
    api.POST('/v1/notes', { body: { title: 'Hello', body: '' } }),
  );
} catch (error) {
  if (isApiError(error) && error.code === 'validation_failed') {
    showFieldErrors(error.errors); // [{ path, message }], in the user's language
  }
}

// Optimistic concurrency: read, then write only if nobody changed it.
const read = await api.GET('/v1/notes/{id}', { params: { path: { id } } });
await api.PATCH('/v1/notes/{id}', {
  params: { path: { id }, header: { 'If-Match': etagOf(read) } },
  body: { title: 'Renamed' },
});

const realtime = createRealtime({ url: 'https://api.example.com' }); // the cookie
```

## A Node script (API key)

```ts
import {
  createApiClient,
  filterParam,
} from '@nestjs-monorepo/api-client';

const api = createApiClient({
  baseUrl: process.env.API_URL!,
  credentials: { apiKey: process.env.API_KEY! }, // sk_<id>_<secret>
});

// Everything changed since the last sync, page after page.
for await (const note of api.items('/v1/notes', {
  limit: '100',
  sort: 'updatedAt',
  'updatedAt.gte': lastSync,
  filter: filterParam({
    field: 'status',
    op: 'in',
    value: ['draft', 'published'],
  }),
})) {
  await save(note);
}
```

## A mobile app (user token)

```ts
const api = createApiClient({
  baseUrl: 'https://api.example.com',
  credentials: { token: () => tokens.current() }, // asked before every request
  lang: user.language,
});
const realtime = createRealtime({
  url: 'https://api.example.com',
  token: () => tokens.current(), // asked on every (re)connection
});
```

`tokens.current()` is yours: it returns the access token from `POST
/v1/auth/token`, renewed with `POST /v1/auth/token/refresh` before its 15
minutes are up.

## The bell icon

The count from the API once, then the events keep it current: no polling.

```ts
import {
  createRealtime,
  unwrap,
  watchNotifications,
} from '@nestjs-monorepo/api-client';

let unread = (await unwrap(api.GET('/v1/notifications/unread-count'))).unread;
let loadedAt = new Date().toISOString();
let items = (
  await unwrap(
    api.GET('/v1/notifications', { params: { query: { limit: 20 } } }),
  )
).items;

const realtime = createRealtime({ url: 'https://api.example.com' });
const stop = watchNotifications(realtime, {
  onUnread: (count) => (unread = count), // after every change and delivery
  onItem: (item) => {
    items = [item, ...items];
    loadedAt = item.createdAt;
  },
  onRead: ({ id, readAt }) =>
    (items = items.map((n) =>
      n.id === id ? { ...n, read: true, readAt } : n,
    )),
  onReadAll: () => (items = items.map((n) => ({ ...n, read: true }))),
  onRemoved: (id) => (items = items.filter((n) => n.id !== id)),
});

// Opening the panel: mark what it shows as read (not what arrives meanwhile).
await api.POST('/v1/notifications/read-all', { body: { before: loadedAt } });

// Leaving the page
stop();
realtime.close();
```

In React, Vue or Svelte, put the setters of your state in the handlers and
call `stop()` on unmount. After a reconnection (`realtime.socket.on('connect', …)`),
read the count again: events sent while offline are not replayed.

## Realtime events

`RealtimeEvents` types each one; `realtime.on(event, handler)` returns the
function that removes it.

| Event                        | Payload                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `notification`               | a notification, as `GET /v1/notifications` lists it                                                                              |
| `notification.read`          | `{ id, readAt }`                                                                                                                 |
| `notifications.read-all`     | `{ before, updated }`                                                                                                            |
| `notification.removed`       | `{ id }`                                                                                                                         |
| `notifications.unread-count` | `{ unread }`                                                                                                                     |
| `data.export-ready`          | `{ id, name, rows, url }`                                                                                                        |
| `data.import-finished`       | `{ id, name, rows, imported, created, updated, failed, stopped? }`                                                               |
| `data.progress`              | `{ id, name, kind, processed }` (an import also `imported`, `failed`), throttled                                                 |
| `data.failed`                | `{ id, name, kind, error }`: an export or import failed for good or was cancelled                                                |
| `bulk.progress`              | `{ id, name, action, processed, done, failed }`, every few hundred items                                                         |
| `bulk.failed`                | `{ id, name, action, error }`: a queued run failed for good (items done stay done)                                               |
| `bulk.finished`              | `{ id, name, action, done, failed }`, of a cancelled run too (results: `GET /v1/bulk/{id}`)                                      |
| `document.ready`             | `{ id, subject, recordId, attachmentId }`: a PDF you asked for, issued (download: `GET /v1/attachments/{attachmentId}/download`) |
| `document.failed`            | `{ id, subject, recordId, error }`                                                                                               |
| `approval.assigned`          | `{ id, subject, recordId, action, stage }`: a request waits for you (or someone you stand in for)                                |
| `approval.decided`           | `{ id, status, round, stage, decision }`: a decision on a request you made or decide, or its end                                 |
| `approval.applied`           | `{ id, subject, recordId, outcomeAppliedAt }`: an approved request's outcome was applied                                         |
| `ai.ready`                   | `{ id, subject, recordId, task }`: an AI run you asked for finished (`GET /v1/ai/runs/{id}`)                                     |
| `ai.failed`                  | `{ id, subject, recordId, error }`                                                                                               |
| `record.commented`           | `{ subject, recordId, commentId, action }`: a comment on a record you watch was added, edited or removed                         |
| `record.attachments.changed` | `{ subject, recordId, attachmentId, action }`: a file on a record you watch was added or removed                                 |
| `record.presence`            | `{ subject, recordId }`: someone started or stopped viewing or editing a record you view (`GET /v1/presence/{subject}/{recordId}`) |

`await realtime.whoami()` says who the connection acts as. A feature that
pushes a new event (`Realtime.toPrincipal()`) defines it next to its code
with `defineRealtimeEvent()` (apps/api/src/modules/realtime/realtime.events.ts),
which puts it in the OpenAPI document (`x-realtime-events`);
`pnpm client:generate` writes `src/realtime-events.ts`, and `RealtimeEvents`
in `src/realtime.ts` follows it.
