# Comments

Comments on a record: threads with replies, mentions and notifications. Whoever may read a record may read and write its comments.

## What it does

- **Threads** with one level of replies.
- **Edit, remove, resolve and reopen.**
- **`@` mentions** of people who may read the record.
- **Notifications and realtime** to the people involved.
- **Audited**, without the text.

## Use it

Generate a feature with it:

```bash
pnpm feature:add invoices --addons comments
```

Or add it to a feature module. This is the only switch:

```ts
import { CommentsModule } from '../../modules/comments/comments.module.js';

imports: [CommentsModule.forRecord(INVOICE)],
```

```http
POST /v1/invoices/{id}/comments
Content-Type: application/json

{ "body": "Please check the total, @ada@example.com" }
```

`GET /v1/lists/{subject}` then says `capabilities.comments`. It needs `QueuesModule` and what notifications and realtime need.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/<records>/{id}/comments` | reads the record | oldest first, cursor pages |
| `POST /v1/<records>/{id}/comments` | reads the record | `{ body, parentId? }`, 201. `parentId` answers a top-level comment. 400 `comment_reply_too_deep`, 409 `comment_thread_resolved`, `comment_thread_full` |
| `PATCH /v1/<records>/{id}/comments/{commentId}` | the author | `{ body }`, sets `editedAt`. 403, 409 `legal_hold` |
| `DELETE /v1/<records>/{id}/comments/{commentId}` | the author, or may `update` the record | for good, with a thread's replies. 403, 409 `legal_hold` |
| `POST /v1/<records>/{id}/comments/{commentId}/resolve` | the thread's author, or may `update` the record | marks the thread resolved. 400 `comment_not_thread`, 403 |
| `POST /v1/<records>/{id}/comments/{commentId}/reopen` | as for resolve | reopens it. 400 `comment_not_thread`, 403 |

A caller who may not read the record gets the 404 of a missing record.

List filters: `?sort=-createdAt`, `?author=user:<id>`, `?createdAt.gte=`, `?parentId=<id>` (one thread's replies), `?parentId.isNull=true` (the threads), `?resolvedAt.isNull=true` (open) or `false`.

## Mentions and notifications

- Write `@ada@example.com` or `@user:<id>`. Only the first 20 count.
- Only active members of the tenant who may read the record are kept in `mentions`. Anyone else is dropped without an error, so a mention never tells who exists. Those kept get `comment.mentioned`.
- A reply tells the thread's author (`comment.replied`).
- The record's watchers who may still read it get `comment.added`, collapsed per record. The author, those mentioned and the thread's author are left out.
- Your first comment on a record makes you watch it.
- Each comment carries `authorName` and `mentionNames`. A member who left keeps their name.
- `record.commented` (`{ subject, recordId, commentId, action }`) goes over realtime to the record's watchers and whoever made the change, those who may read the record, 200 at most.

## Limits

- A comment is 1 to 10 000 characters.
- A thread takes 200 replies.
- **A record under a legal hold** keeps its comments: no edit, no removal (409 `legal_hold`).
- Comments are deleted with their record when it is deleted for good.

## What is kept

- Audit: `comment.added`, `comment.edited`, `comment.removed`, `comment.resolved`, `comment.reopened`. Never the text.
- A person's comments are in their data export (`comments`). When the account is deleted they stay as "[deleted]" by `anonymous`, and mentions of the person go.
- On a record under a legal hold, comments stay as they are until the night after its release. An address someone typed in full to mention them stays in that text. The web app's comment box writes `@user:<id>` instead.

## Remove it

`pnpm module:remove comments` is a dry run, and `--apply` does it. No other module uses it. Its table (`comments`) stays ([removing a module](../../../../../docs/removing-a-module.md)).
