# Logging

The app's logger, one log line per request, and masking of secrets.

## What it does

- **Format:** one JSON object per line in production, readable text elsewhere. Logs go to stdout.
- **Trace ids:** lines carry the active trace id when [observability](../observability/README.md) is on.
- **Request id:** each request gets an `X-Request-Id`, returned in the response. A safe one from the proxy or client is kept.
- **Request log:** one line when a request ends, with method, path, status, duration, IP and request id. `/health` is skipped.
- **Levels:** 5xx is an error and 4xx a warning. 503 is a warning, because it means "retry".
- **Masked keys:** headers such as `authorization`, `cookie` and `x-api-key`, and fields such as `password`, `token` and `secret`. This applies at any depth, including an error's `cause`.
- **Masked text:** PEM private keys, `Bearer` and `Basic` credentials, JWTs, passwords in URLs, and `name=value` pairs of secret names. This covers messages and stack traces.
- **Secret variables:** variables a config marks with `secret()` are masked too.

## Use it

Log with Nest's `Logger`. Structured parameters stay fields of the line:

```ts
this.logger.log('Invoice paid', { invoiceId });
```

Declare your module's own secrets at module scope, for example in its `*.config.ts`:

```ts
import { declareSecrets } from '../../core/logging/redaction.js';

declareSecrets({
  headers: ['x-billing-key'],
  fields: ['billingSecret'],
  patterns: [/bk_[a-z0-9]{24}/],
});
```

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `LOG_LEVEL` | `log` | Lowest level written: `verbose`, `debug`, `log`, `warn`, `error` or `fatal`. |
| `LOG_FORMAT` | `json` in production, else `text` | `json` or `text`. |

## Limits

- Declare secrets at import time. A declaration after the logger is built throws.
- A secret in free text with none of the shapes above is not masked.
