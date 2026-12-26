# Search

One search box over every record that declares `.searchable()` fields, best matches first across kinds.

## What it does

- **Only what you may read,** never the recycle bin.
- **Field permissions:** a field you may read on no record, or on some only, is not matched and gives no snippet.
- **Query words:** words match anywhere. `"quoted words"` match as a phrase, `-word` excludes, `or` goes between words.
- **Hits:** `subject`, `id`, `title` (the first string field, else the id), `snippet`, `score`, `link` (`/<path>/<id>`) and `subjectLabel` (from the declaration's noun).
- **More than records:** attachments adds `Attachment` hits, from the files' text.

## Use it

Mark a field, and the record is searched. `SearchModule` is in `app.module.ts`.

```ts
title: field.string().searchable(),
```

```http
GET /v1/search?q=dark%20mode%20-legacy&subject=Invoice&limit=10
```

To add hits of your own, list a provider like this in your module:

```ts
import { Injectable } from '@nestjs/common';
import type { Principal } from '../../iam/auth/principal.js';
import { type SearchHit, SearchSource, type SearchSourceProvider } from '../search/search.source.js';

@SearchSource('Invoice')
@Injectable()
export class InvoiceSearch implements SearchSourceProvider {
  async search(principal: Principal, q: string, { limit }: { limit: number }): Promise<SearchHit[]> {
    return []; // only what `principal` may read, best first, at most `limit`
  }
}
```

Its hits are merged with the records' by `score` (0 to 1). It is asked only when `?subject=` is absent or names its subject.

## Routes

| Route | Who | Does |
| ----- | --- | ---- |
| `GET /v1/search` | Anyone signed in | `q` (1 to 200 characters), `subject=` for one kind, `limit=` (1 to 50, default 20). 400 for an unknown parameter |

## Limits

- At most the newest 1,000 matches of each kind of record are ranked (`RANK_CAP`), since ranking reads every row it ranks.
- A snippet is the record's text with `<b>` around the matches, not HTML-escaped. Do not insert it as HTML.
- Costs: [what a search costs](../records/README.md#what-a-search-costs).

## Remove it

`pnpm module:remove search` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)). Remove `attachments` (and what uses it) and `mcp` first. The web app's shell imports the search: edit those files by hand.
