# Deployment mode

Puts the whole deployment in `read-only` or `maintenance`, for a risky migration, a restore or an incident.

## What it does

| Mode | Requests | Workers and cron |
| --- | --- | --- |
| `normal` | Everything works. | Run. |
| `read-only` | GET, HEAD and OPTIONS work. The rest is 503 `read_only`, except routes marked to stay. | Paused and skipped. |
| `maintenance` | Everything is 503 `maintenance`, except routes marked to stay. | Paused and skipped. |

- **Both refusals** are problem documents with `Retry-After: 30`.
- **Marked to stay, in both modes:** health, signing in, switching tenant, the `ops` and platform settings routes, and `GET /v1/features` (it carries `mode`). The operators' other routes, such as `/v1/tenants`, are refused.
- **Workers.** Where they run (`APP_ROLE` `worker` or `all`), a restricted mode pauses this process's queue workers and stops `@Cron` jobs. Running jobs finish. Requests do not wait for this; the log says `Mode read-only: the queue workers have stopped.` when done. `normal` resumes them.
- **Metric:** `app_mode{mode}`.

## Use it

Operators set it like any platform value:

```http
PUT /v1/settings/platform.mode/platform
{ "value": "read-only" }

DELETE /v1/settings/platform.mode/platform      (back to normal)
```

`APP_MODE` in the environment wins over the setting, which then refuses a new value. Use it when the API cannot be reached.

Locked out of ending it? Call the `DELETE` as an operator, with a token for the operators' tenant. Or remove `APP_MODE` and restart.

In your code:

- A route that must keep working in maintenance carries `@AllowInMaintenance()` (`core/http/maintenance.ts`).
- A route whose calls are decided one by one carries `@ReadOnlyPerCall()` (`mode.guard.ts`). In read-only mode the request passes. Each MCP tool call runs only if its tool declares `readOnlyHint: true`.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `APP_MODE` | unset: the setting | Forces `normal`, `read-only` or `maintenance`. |

## Limits

- **Not stopped:** jobs already running, the outbox relay, workflows and webhook deliveries.
- **Sockets in maintenance:** new connections are refused, and the client keeps trying. A message answers `exception` with `errorCode: 'maintenance'` unless its handler carries `@AllowInMaintenance()`. Open sockets stay and still receive pushes.
- **Sockets in read-only:** messages pass. The template's only join and leave rooms. A message of yours that writes must check `ModeService.get()` itself.

## Remove it

`pnpm module:remove mode` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove mcp first; it uses it.
