import {
  Alert,
  AlertAction,
  AlertDescription,
} from '@nestjs-monorepo/ui/components/alert';
import { Button } from '@nestjs-monorepo/ui/components/button';
import { Component, Suspense, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { reloadForBuildUpdate } from '@/lib/sw-update';

/**
 * Around every `lazy()` part of a page. When its file is gone (a deploy since
 * the tab was opened, lib/preload-error.ts), or it breaks later, the part
 * alone says so: the page, and what was typed in it, stays. A class, the only
 * way React offers it. Not the router's CatchBoundary: it takes a component
 * for what to show, so a field shown there (the Markdown editor's) would be a
 * new one at every key.
 */
export class LazyPart extends Component<
  {
    /** Until the file has arrived. */
    loading: ReactNode;
    /** Instead of the part; left out: that it could not be loaded, and a reload. */
    failed?: ReactNode;
    children: ReactNode;
  },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { loading, failed = <PartFailed />, children } = this.props;
    return this.state.failed ? (
      failed
    ) : (
      <Suspense fallback={loading}>{children}</Suspense>
    );
  }
}

/** Offers the reload, never does it: only the person knows what is typed on the page. */
export function PartFailed() {
  const { t } = useTranslation();
  return (
    <Alert>
      <AlertDescription>{t('routeError.part')}</AlertDescription>
      <AlertAction>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={reloadForBuildUpdate}
        >
          {t('build.reload')}
        </Button>
      </AlertAction>
    </Alert>
  );
}
