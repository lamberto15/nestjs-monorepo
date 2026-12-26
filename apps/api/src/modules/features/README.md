# Features

Tells a client which switches this deployment has on, so it can hide what is off. A tenant's own feature flags are [settings](../settings/README.md), not this.

## What it does

- **One route,** `GET /v1/features`, with each switch by name: `true`, `false` or a value (`mode`, `locales`).
- **Each module reports its own switch,** read the way the module reads it, so the answer agrees with its routes. There is no central list.
- **The names depend on the modules installed.**
- **Typed.** The OpenAPI document has every declared name with its schema, so the typed client knows them.

## Use it

For an on or off variable that a route checks with `@RequiresSwitch()`, add the helper to your module's providers:

```ts
import { switchFeature } from '../../core/http/feature.js';

providers: [switchFeature('invoicing', 'Invoicing (`/v1/invoices`).', 'invoices.enabled')],
```

`path` is the configuration key; without one, the module is on whenever it is in the app.

For another value, mark a provider:

```ts
import { z } from 'zod';
import { Feature, type FeatureSwitch } from '../../core/http/feature.js';

@Feature({ invoiceCurrencies: z.array(z.string()) })
@Injectable()
export class InvoiceCurrenciesFeature implements FeatureSwitch {
  value() {
    return ['EUR', 'USD'];
  }
}
```

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/features` | Any signed-in caller | The switches. |

It also answers during onboarding, two-factor enrollment and maintenance mode, so the web app can draw itself.

## Limits

- Switches are read at startup. A change needs a restart.
- A switch that is off leaves its routes out (404) or refuses them (404 `feature_off`).

## Remove it

`pnpm module:remove features` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
The web app reads `/v1/features` in `lib/session.ts`. Delete or mark that code first.
