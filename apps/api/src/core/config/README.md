# Configuration

How a module declares and reads its environment variables. There is no central env file or schema: each module has its own `<name>.config.ts`.

## What it does

- **A wrong value stops the start.** The error names every variable at fault, never its value.
- **An empty value counts as unset** (`FOO=`), with the helpers below.
- **A secret can come from a file.** A variable marked `secret()` is also read from `X_FILE`, the path of a file holding the value (a Docker or Kubernetes secret). Setting both `X` and `X_FILE` is an error.
- **The logger masks secrets.**
- **`env.example` is generated** from the schemas.

## Use it

Declare the variables in `invoices.config.ts`. The file must export `schema`:

```ts
import { registerAs } from '@nestjs/config';
import { z } from 'zod';
import { readEnv } from '../../core/config/env.js';
import { integer, optional, secret } from '../../core/config/env.helpers.js';

export const schema = z.object({
  /** Days an invoice has to be paid. */
  INVOICE_DUE_DAYS: integer(30, { min: 1 }),
  /** Key of the tax office's API. */
  INVOICE_TAX_API_KEY: secret(optional()),
});

export const invoicesConfig = registerAs('invoices', () => {
  const env = readEnv(schema);
  return { dueDays: env.INVOICE_DUE_DAYS, taxApiKey: env.INVOICE_TAX_API_KEY };
});
```

Then add `ConfigModule.forFeature(invoicesConfig)` to the module's `imports`, and inject it:

```ts
@Inject(invoicesConfig.KEY)
private readonly config: ConfigType<typeof invoicesConfig>
```

- **Helpers** (`env.helpers.ts`): `required()`, `optional()`, `withDefault()`, `integer(default, { min, max })`, `flag('on' | 'off')` (a boolean), `choice([...], default)`, `list()` (comma separated), `baseUrl()`. Plain Zod works too.
- **Document every variable** with a comment or `.describe()`: it is the line in `env.example`. A required one also takes `.meta({ example })`.
- **Regenerate `env.example`** with `pnpm env:example`. CI checks it with `pnpm env:check`.

## Limits

- Never edit `env.example` by hand, and never write `.env` files from code.
- The app imports `ConfigModule.forRoot()` itself (`app.module.ts`). This folder is a library with no module of its own.
