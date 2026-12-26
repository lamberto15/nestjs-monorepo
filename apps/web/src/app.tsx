import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import {
  RouterProvider,
  createRouter,
  type RouterHistory,
} from '@tanstack/react-router';
import type { i18n as I18n } from 'i18next';
import type { ReactNode } from 'react';
import { I18nextProvider, useTranslation } from 'react-i18next';
import { DirectionProvider } from '@nestjs-monorepo/ui/components/direction';
import { ThemeProvider } from '@nestjs-monorepo/ui/components/theme-provider';
import { Toaster } from '@nestjs-monorepo/ui/components/sonner';
import { NotFound } from '@/components/not-found';
import { ReauthDialog } from '@/components/reauth-dialog';
import { RouteError } from '@/components/route-error';
import { clearAllRecent } from '@/features/search/recent';
import {
  dropSubscription,
  rememberDevice,
  rememberedDevice,
} from '@/features/notifications/web-push';
import { createQueryClient } from '@/lib/errors';
import { createSession, registerSessionReset } from '@/lib/session';
import { routeTree } from '@/routeTree.gen';

// Signed out (here, in another tab, an idle or absolute limit): no search of
// the session stays in this browser. Registered here, not by the palette:
// its route chunk loads lazily and may not be loaded when the session ends.
// A switch to another tenant or account keeps each list under its own
// identity (features/search/recent.ts), unseen by the other.
registerSessionReset((change) => {
  if (change === 'clear') {
    clearAllRecent();
    // The session ended by itself: the device row can't be removed now, but
    // this browser stops receiving the user's notifications.
    if (rememberedDevice()) {
      void dropSubscription().catch(() => {});
      rememberDevice(null);
    }
  }
});

/** The router; a test passes a memory history. */
export function createAppRouter(
  queryClient: QueryClient,
  history?: RouterHistory,
) {
  return createRouter({
    routeTree,
    context: { queryClient, session: createSession(queryClient) },
    defaultNotFoundComponent: NotFound,
    defaultErrorComponent: RouteError,
    defaultPreload: 'intent',
    // Back and forward come back to where the page was scrolled (a new
    // page starts at the top either way).
    scrollRestoration: true,
    ...(history && { history }),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

/**
 * The query client and the router, wired together: the global error handler
 * (lib/errors.ts) sends a user whose session ended to sign-in, back to the
 * page they were on afterwards. Its redirects pass a form's unsaved-changes
 * guard (`ignoreBlocker`, lib/unsaved-changes.ts): the page cannot go on
 * under the session that ended or is restricted.
 */
export function createApp(history?: RouterHistory) {
  let router: AppRouter | undefined;
  const queryClient = createQueryClient(() => {
    const current = router;
    return (
      current && {
        currentHref: () => current.state.location.href,
        inApp: () =>
          current.state.matches.some((match) => match.routeId === '/_app'),
        toSignIn: (redirect) =>
          void current.navigate({
            to: '/sign-in',
            search: { redirect },
            ignoreBlocker: true,
          }),
        toOnboarding: () => {
          if (current.state.location.pathname !== '/onboarding') {
            void current.navigate({ to: '/onboarding', ignoreBlocker: true });
          }
        },
        toMfaSetup: () => {
          if (current.state.location.pathname !== '/account/security') {
            void current.navigate({
              to: '/account/security',
              ignoreBlocker: true,
            });
          }
        },
        invalidate: () => void current.invalidate(),
      }
    );
  });
  router = createAppRouter(queryClient, history);
  return { queryClient, router };
}

declare module '@tanstack/react-router' {
  interface Register {
    router: AppRouter;
  }
  interface StaticDataRouteOption {
    /**
     * The i18n key of the page's name in the document title (`PageTitle`),
     * for a page the menu does not list.
     */
    title?: string;
  }
}

/**
 * Every provider, in one place that main.tsx and the app test share. A
 * provider that needs the router (nuqs's adapter) goes in the root route
 * (routes/__root.tsx), never around RouterProvider.
 */
export function App(props: {
  router: AppRouter;
  queryClient: QueryClient;
  i18n: I18n;
}) {
  return (
    <I18nextProvider i18n={props.i18n}>
      <ThemeProvider>
        <LanguageDirection>
          <QueryClientProvider client={props.queryClient}>
            <RouterProvider router={props.router} />
            <ReauthDialog />
            <Toaster />
          </QueryClientProvider>
        </LanguageDirection>
      </ThemeProvider>
    </I18nextProvider>
  );
}

/**
 * The language's direction for Base UI's components (menus, popovers,
 * selects, sliders, and the data tables that copy it into `dir`): they read
 * its DirectionProvider, never `<html dir>`, and are left to right without
 * one. Inside the i18n provider, so a change of language re-renders it.
 */
export function LanguageDirection(props: { children: ReactNode }) {
  const { i18n } = useTranslation();
  return (
    <DirectionProvider direction={i18n.dir()}>
      {props.children}
    </DirectionProvider>
  );
}
