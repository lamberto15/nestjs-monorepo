# From template to product

The steps between a fresh copy and a product of your own, in order: put it in your repository, name it, make your administrator, choose the tenancy, remove what you don't need, build, deploy. To try the template first: [quickstart](quickstart.md).

## 1. Put it in your repository

```bash
pnpm create nestjs-monorepo my-app
cd my-app
git remote add origin <your repository's URL>
git push -u origin main
```

`--version 0.2.0` starts from another release. The template stays as the `template` remote, which is what a later release is merged from ([upgrading](upgrading.md)).

**The licence.** The template is [MIT](../LICENSE), commercial use included. Your project may take any licence: keep the template's notice with its code (leave `LICENSE`, or rename it `LICENSE-template` and add your own).

### Renaming

`pnpm create nestjs-monorepo` names the root package, the development services and the README's title. The rest is yours:

| What | Where | Change it? |
| --- | --- | --- |
| The name people see | `apps/web/src/locales/en/common.json` (`app.name`), `apps/web/index.html` (`<title>`), `apps/web/vite.config.ts` (the PWA manifest) | Yes |
| The API's name | `API_TITLE` in `apps/api/src/core/http/openapi.ts`, then `pnpm client:generate` | Yes |
| The sender and the service | `MAIL_FROM` and `SERVICE_NAME` in the environment. Authenticator apps and passkeys show `SERVICE_NAME`. | Yes |
| The workspace scope | `@nestjs-monorepo/*`, in every package and import | Optional: the packages are never published |
| The image | `publish.yml` publishes `ghcr.io/<owner>/<repo>` | Nothing to edit |
| Internal labels | an advisory lock name (`core/database/roles.ts`), the cursor key label (`core/http/cursor-seal.ts`), the schematic's `$id` | No: nobody sees them |
| The template's own files | `SECURITY.md`, `CONTRIBUTING.md`, the issue forms, `website/` and `docs/releases/` | Replace the first three with yours. `website/` and `.github/workflows/docs.yml` publish the template's documentation, and do nothing in your repository: delete them if you want. |

To change the scope, for example to `@acme/` (GNU `sed` takes `-i` without `''`):

```bash
git grep -l '@nestjs-monorepo/' | xargs sed -i '' 's#@nestjs-monorepo/#@acme/#g'
pnpm install && pnpm build && pnpm test
```

## 2. Choose the tenancy

Decide before the first start of a database, because it makes the first tenant. Set `TENANCY` in `apps/api/.env`:

- **`multi`** (the default): many customers on one deployment. The first start makes the operators' tenant (`Operators`, slug `operators`). Also set `OPERATOR_TENANT=operators`, or nobody may use the operators' routes. Add customers with `pnpm ops tenant:create <slug> -a <email>`, or let them sign up (`AUTH_SIGN_UP=on` and `TENANT_SIGN_UP=on`).
- **`single`**: one tenant (`Default`, slug `default`). Its people are the operators, each as far as their role allows.

You may switch later without moving data:

- To `multi`: also set `OPERATOR_TENANT=default`.
- To `single` with several tenants: the oldest becomes the one, and no more can be made.

Why both work on one schema: [tenancy](tenancy.md).

## 3. Make your administrator

Before the first start, set these in `apps/api/.env`:

```bash
ADMIN_EMAIL=you@your-domain.com
ADMIN_PASSWORD=<a password of your own>
```

The first start makes that account, verified and ready to sign in.

**If you started without them,** the administrator is `admin@example.com`, and its password is in the API's log, once. That account must first change its password, replace the placeholder address, and open the link mailed to the new one (in development, a file in `apps/api/.data/mail`). The web app walks through it. Until then every other route answers 403 `onboarding_required`.

**A lost password:** `pnpm ops user:reset-password <email>`.

## 4. Remove what you don't need

Do this early, while nothing of yours uses a module:

```bash
pnpm module:list                    # what can go now, and what uses the others
pnpm module:remove forms            # a dry run
pnpm module:remove forms --apply    # does it
```

Then run `pnpm build && pnpm lint && pnpm test && pnpm test:e2e` and commit. What each module does: [modules](modules.md). What a removal touches: [removing a module](removing-a-module.md).

## 5. Build your features

- [Your first feature](first-feature.md), then [every option](adding-a-feature.md) of the generator.
- [Extending](extending.md): build on a module without editing it, so upgrades stay cheap.
- [Development](development.md): the daily commands. [Testing](testing.md): how the tests run.
- [AI-assisted development](ai-assisted-development.md), if a coding agent works with you.

`AGENTS.md` holds the rules the code follows. Keep them, and write your own decisions in a section of your own.

## 6. Deploy

- [Deployment](deployment.md): the image, its three commands and what it needs.
- [Production checklist](production-checklist.md): before the first customer.

The app takes your version tags as `app-v1.2.3`, since the `v*` tags are the template's ([your own version tags](upgrading.md#your-own-version-tags)).
