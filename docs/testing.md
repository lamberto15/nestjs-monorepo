# Testing

What to test where, and how the tests run. A change comes with the tests that prove it, in the module's own files.

| Tests | Where | Run |
| --- | --- | --- |
| Unit (API) | `*.spec.ts` next to the code | `pnpm --filter api test` |
| End-to-end (API) | `*.e2e-spec.ts`, one set per module | `pnpm --filter api test:e2e` |
| Web | `*.test.tsx` next to the code | `pnpm --filter @nestjs-monorepo/web test` |
| Browser | `apps/web-e2e` | `pnpm test:e2e:web` |

Add a path for one file: `pnpm --filter api test src/core/http/etag.spec.ts`. The end-to-end and browser tests need PostgreSQL and Redis (`pnpm services:up`).

Run what your change needs. CI runs everything ([CI](ci.md)).

## End-to-end tests of the API

They run against a real PostgreSQL and Redis, because locks, concurrency and row-level security don't show up in a mock.

- **Each file has its own database,** a copy of one that was migrated at the start of the run. Tests don't clean up after themselves.
- **The app connects as the restricted role,** as in production.
- **A test boots its own module, not the app:** `bootModules(...)`, then `app.inject()`. A module that can't be tested alone is not self-contained.
- **A read outside every tenant fails the test.** Give it one: `tenancy.run(tenantId, …)`.

```ts
import { bootModules } from '../../../test/boot.js';
import { recordsTenant, testItemModules } from '../../../test/records.js';

const app = await bootModules(...testItemModules(), CustomersModule);
const team = await recordsTenant(app); // a tenant with an admin, an editor, a viewer…

const response = await app.inject({
  method: 'GET',
  url: '/v1/customers',
  headers: team.viewer.headers,
});
```

A generated feature's spec is a complete example.

**Variables** a file needs go in `vi.hoisted()` at its top: the environment is read once, when the modules are imported.

| Helper in `apps/api/test` | Gives |
| --- | --- |
| `auth.ts` | Users, sign-ins, tokens, API clients |
| `access.ts` | Tenants with an administrator, members, role ids |
| `records.ts` | A tenant with people in each role, records |
| `account.ts`, `sso.ts`, `webhooks.ts`, `software-authenticator.ts` | Browsers, identity providers, webhook receivers, a passkey authenticator |

`TEST_LOGS=1` shows the app's errors and warnings. `TEST_DATABASE_URL` and `REDIS_URL` point a run at other servers.

The S3 test runs only when `S3_TEST_ENDPOINT` is set (`pnpm storage:up` starts a store and prints its key).

## Web tests

Vitest in a simulated browser. `useSignedIn()` signs a user in with the permissions you name, `server.use()` says what the API answers, and `renderApp('/tags')` renders the real app at an address ([an example](web-app.md#add-a-page)).

## Browser tests

`pnpm test:e2e:web` builds everything, then drives the built app with Playwright, as in production. Write one only for a user flow your change adds or changes.

- They use a database of their own, `app_browser_tests`. Yours is left alone.
- They sign in once per role, with the demo seed's people.
- A serious accessibility finding fails the test, and so does a violation of the Content-Security-Policy.
- `E2E_BASE_URL`, `E2E_BROWSER_CHANNEL` and `E2E_CREDENTIALS` change the defaults.

## Coverage

The `test:cov` script of the API, the web app and the client fails under the thresholds in their `vitest.config.ts`. Raise a threshold when your change lifts the number; never lower one. The end-to-end suite has its own: `pnpm --filter api test:e2e --coverage`.

## Fixtures

`apps/api/test/fixtures` is code only the tests use:

- `test-items`: the hand-written example of a record, with an add-on of its own.
- `generated-feature`: what the generator writes with every add-on. A test fails when it differs from the generator's output, so never edit it by hand.

## When a run fails

- **"sorry, too many clients already":** several runs share one PostgreSQL. Run one at a time.
- **`e2e_…` databases left on the server:** a run was killed before its cleanup. Drop them.
- **A variable has no effect under `pnpm test:e2e`:** Turborepo passes only those `turbo.json` names. Run `pnpm --filter api test:e2e`.
