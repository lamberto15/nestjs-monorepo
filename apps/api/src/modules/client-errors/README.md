# Client errors

The web app reports errors it did not expect, and the API logs them.

## What it does

- **Logged at `error`** with the report's id, source, route and message, and the stack on its own line. Redaction applies, as to every server log line.
- **Nothing is stored** beyond the log.
- **Public,** because an error can happen before sign-in. The answer says nothing about any account.

## Use it

The web app already calls it: `reportClientError` in `apps/web/src/lib/report-error.ts` covers React's error callbacks, uncaught window errors and a route's error page.

```http
POST /v1/client-errors
{ "id": "a1b2c3", "source": "route", "message": "Cannot read properties of undefined", "path": "/invoices" }
```

`source` is one of `uncaught`, `caught`, `recoverable`, `window`, `rejection`, `request`, `route`. `stack` is optional.

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `POST /v1/client-errors` | Public | Logs the report. 204, or 400 `validation_failed`. |

## Limits

- 120 a minute per address, above the web app's own 20 a minute per tab. The global limit applies too.
- Sizes: `id` 32 characters, `message` 2,000, `stack` 8,000, `path` 2,000.

## Remove it

`pnpm module:remove client-errors` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The web app calls the route (`lib/report-error.ts`), so delete or mark that code first. A failed report is ignored silently.
