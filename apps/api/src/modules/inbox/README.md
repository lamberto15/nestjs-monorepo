# Inbox

One list of what waits on the caller in the current tenant, such as approvals to decide.

## What it does

- **Merges sources** that other modules provide, newest first. `approval` (from [approvals](../approvals/README.md)) is the one that ships.
- **Keeps nothing.** Each source reads its own state when asked, so an item is gone once the work is done.
- **Shows only what the caller may see.** Each source sees to that.
- **Dismisses** an item, if its source allows it.

## Use it

```http
GET /v1/inbox?source=approval&limit=20
```

Each item has a `key` (`<source>:<id>`), `kind`, `at`, `dueAt`, `link`, `subject`, `recordId`, `data` and `canDismiss`.

To add a source, write a provider and list it in your module. Nothing else registers it:

```ts
import type { Principal } from '../../iam/auth/principal.js';
import { InboxSourceOf, type InboxEntry, type InboxSource } from '../../modules/inbox/inbox.source.js';

@InboxSourceOf('mention')
@Injectable()
export class MentionInbox implements InboxSource {
  async items(user: Principal, { limit, after }: { limit: number; after?: string }): Promise<InboxEntry[]> {
    // up to `limit` entries, newest first by `id`, only those with id < after
    return [];
  }

  async dismiss(user: Principal, id: string) {
    // optional: mark it read
  }
}
```

The in-app assistant reads the list with its `list_inbox` tool.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/inbox` | signed in or API key | Lists items, cursor pages. `?source=` narrows. 404 for an unknown source, 400 for a bad cursor. |
| `POST /v1/inbox/dismiss` | signed in or API key | Body `{ key }`. 400 if the item is done at its source, 404 if it is not yours. |

## Limits

- An `id` must be a UUIDv7: it orders the list across sources.
- A source name has no `:`. Two sources with one name stop the app at startup.
- Two entries with the same `dedupe` on one page show once.
- Put nothing in `data` that the caller may not read.

## Remove it

`pnpm module:remove inbox` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Remove [approvals](../approvals/README.md) first. Change the web app's work page by hand.
