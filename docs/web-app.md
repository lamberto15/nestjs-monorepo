# The web app

How `apps/web` is organised, and how to add a page. A generated feature brings its own pages ([your first feature](first-feature.md)); this is for the rest.

## What it is made of

React with Vite, TanStack Router for pages, TanStack Query for data, i18next for texts. The components in `packages/ui` are shadcn and Dice UI ones, styled with Tailwind.

| Folder in `apps/web/src` | Holds |
| --- | --- |
| `routes/` | One small file per address. The folders are the path. |
| `features/<name>/` | A feature: its queries (`api.ts`), pages and forms, menu entry (`nav.ts`) and tests |
| `components/` | Shared parts: data tables, pickers, dialogs |
| `lib/` | Shared logic: the session, errors, dates, permissions |
| `locales/en/` | Texts, one file per feature |

In development Vite serves the app and passes the API's paths on, so both share one origin. In production the API serves the build ([core/web](../apps/api/src/core/web/README.md)).

`pnpm client:generate` carries the API's routes to the pages as types. A page that asks for what the API doesn't have does not compile:

```mermaid
flowchart LR
  A["API<br/>routes"] --> O["openapi.json"] --> C["Typed<br/>client"] --> Q["Query<br/>api.ts"] --> P["Page"]
```

## Add a page

1. **The data:** a query in `features/loyalty/api.ts`, with the typed client:

   ```ts
   import { unwrap } from '@nestjs-monorepo/api-client';
   import { queryOptions } from '@tanstack/react-query';
   import { api } from '@/lib/api';

   export const tagsQuery = queryOptions({
     queryKey: ['loyalty', 'tags'],
     queryFn: () => unwrap(api.GET('/v1/tags')),
   });
   ```

   A path, parameter or body the API doesn't have is a type error. After a change of the API: `pnpm client:generate`.
2. **The page:** `features/loyalty/loyalty-page.tsx`.

   ```tsx
   import { useQuery } from '@tanstack/react-query';
   import { useTranslation } from 'react-i18next';
   import { Page, PageHeader } from '@/components/page-header';
   import { tagsQuery } from './api';

   export function LoyaltyPage() {
     const { t } = useTranslation('loyalty');
     const tags = useQuery(tagsQuery);
     return (
       <Page>
         <PageHeader title={t('title')} />
         <ul>
           {tags.data?.items.map((tag) => (
             <li key={tag.id}>{tag.name}</li>
           ))}
         </ul>
       </Page>
     );
   }
   ```
3. **Its address:** `routes/_app/loyalty.tsx`. Pages under `_app` need a signed-in user. `pnpm dev` adds the route to `routeTree.gen.ts`; never edit that file.

   ```tsx
   import { createFileRoute } from '@tanstack/react-router';
   import { LoyaltyPage } from '@/features/loyalty/loyalty-page';

   export const Route = createFileRoute('/_app/loyalty')({
     component: LoyaltyPage,
   });
   ```

   To refuse whoever lacks a permission, add `beforeLoad: requirePermission('Access.manageTags')` (`@/features/access/gate`).
4. **The menu entry:** `features/loyalty/nav.ts`. The menu finds it by itself.

   ```ts
   import { StarIcon } from 'lucide-react';
   import type { NavContribution } from '@/nav';

   export default {
     group: 'workspace',
     order: 50,
     to: '/loyalty',
     label: 'loyalty:nav',
     icon: StarIcon,
   } satisfies NavContribution;
   ```

   `permission` hides it from those who lack one. That is a courtesy: the API is what refuses.
5. **The texts:** `locales/en/loyalty.json`, for example `{ "nav": "Loyalty", "title": "Loyalty" }`.
6. **The test:** `features/loyalty/loyalty.test.tsx`. It renders the real app at an address, with the API's answers given here.

   ```tsx
   import { screen } from '@testing-library/react';
   import { http, HttpResponse } from 'msw/http';
   import { expect, it } from 'vitest';
   import { renderApp } from '@/test/render-app';
   import { server } from '@/test/server';
   import { useSignedIn } from '@/test/signed-in';

   it('lists the tags', async () => {
     useSignedIn([]);
     server.use(
       http.get('/v1/tags', () =>
         HttpResponse.json({ items: [{ id: 't1', name: 'Partner' }] }),
       ),
     );
     await renderApp('/loyalty');
     expect(await screen.findByText('Partner')).toBeVisible();
   });
   ```

## Add a component

Look in Dice UI first, then shadcn, and add it with the CLI from `apps/web`:

```bash
pnpm dlx shadcn@latest add accordion
```

It lands in `packages/ui/src/components`. Many are there already, so look first. Import it from `@nestjs-monorepo/ui/components/<name>`.

## Conventions

- **Dates** are in the user's time zone: `useDateTimeFormat()` to show one, `<DateTimeInput>` to enter one. Never `toLocaleString()`.
- **Errors** of queries and mutations are shown by one handler (`lib/errors.ts`). A form shows its own.
- **Permissions:** `<Can>` shows a part only to those who may use it.

The full rules, which coding agents read too: [apps/web/AGENTS.md](../apps/web/AGENTS.md).

## Look and brand

- **Colours and fonts:** the CSS variables in `packages/ui/src/styles/globals.css`.
- **A tenant's logo and colour:** administrators set them in the app ([modules/branding](../apps/api/src/modules/branding/README.md)).
- **The app's name:** [renaming](getting-started.md#renaming).

## Scripts

With `pnpm --filter @nestjs-monorepo/web <script>`: `test`, `typecheck`, `build`, `preview`, `size` (the bundle's budget) and `pwa:icons`. `pnpm --filter @nestjs-monorepo/ui storybook` shows the components.
