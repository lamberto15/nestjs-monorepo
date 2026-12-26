# HTTP client

The defaults for calling other services, with `@nestjs/http-client` and `@nestjs/resilience`.

## What it does

- **Every registered client** sends `SERVICE_NAME` as its user agent, times out after 10 seconds and retries idempotent requests.
- **Resilience policies** default to a 5 second timeout, 3 attempts with backoff, and a circuit breaker. It opens for 30 seconds when half of at least 10 calls fail.

## Use it

Register a client in your module:

```ts
import { HttpClientModule } from '@nestjs/http-client';
import { SharedHttpClientModule } from '../../core/http-client/http-client.module.js';

@Module({
  imports: [
    SharedHttpClientModule,
    HttpClientModule.register({ name: 'tax-office', baseUrl: 'https://tax.example.com' }),
  ],
})
export class InvoicesModule {}
```

Inject it in a service:

```ts
import { HttpClient, InjectHttpClient } from '@nestjs/http-client';

constructor(@InjectHttpClient('tax-office') private readonly http: HttpClient) {}
```

For a policy of your own, call `ResilienceService.create()` and run the work through the policy's `execute()`.

## Limits

- **Do not use it for a URL a tenant supplies.** Use `safeFetch` ([core/http](../http/README.md)), which refuses private addresses.

## How it works

`ResilienceModule` has a global interceptor that retries routes. List this module after `SharedIdempotencyModule` (and the usage module), so a request is stored and metered once.
