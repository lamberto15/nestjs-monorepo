import type { AnyRouter } from '@tanstack/react-router';
import { reportClientError } from '@/lib/report-error';
import { reloadForBuildUpdate } from '@/lib/sw-update';

/**
 * A file of the build this tab started with is gone (deployed since: the
 * server answers 404 for a hashed file it no longer has). Vite's documented
 * answer is its `vite:preloadError` event and a reload. But a page's chunk is
 * loaded as soon as the pointer is over its link (`defaultPreload`), and a
 * reload then would drop what the user typed. So the event only marks the
 * tab, which reloads where nothing is lost: once the user has gone to another
 * page, or when that page itself could not be shown (RouteError); a part of
 * the page shown only says it is missing (LazyPart). Once a minute at most: a
 * file still missing after the reload is a real failure, and its error stays
 * where it shows.
 *
 * The event is not prevented: Vite then resolves the import to nothing, and
 * the page would fail on that instead.
 */
const RELOADED_AT = 'preload-error-reloaded-at';
const ONCE_MS = 60_000;

let missing = false;
// Memory is the fallback for a browser that blocks storage.
let reloadedAt = 0;

function lastReload(): number {
  try {
    return Number(sessionStorage.getItem(RELOADED_AT)) || 0;
  } catch {
    return reloadedAt;
  }
}

function recordReload(now: number) {
  reloadedAt = now;
  try {
    sessionStorage.setItem(RELOADED_AT, String(now));
  } catch {
    // memory only
  }
}

/** Reloads into the new build when a file of this one is gone: only where nothing typed is lost. */
export function reloadIfFileIsMissing() {
  const now = Date.now();
  if (!missing || now - lastReload() < ONCE_MS) {
    return;
  }
  recordReload(now);
  reloadForBuildUpdate();
}

/** Listens on the window and to the router; returns the removal. */
export function listenForPreloadErrors(
  router: Pick<AnyRouter, 'subscribe'>,
  target: Window = window,
) {
  const onPreloadError = (event: VitePreloadErrorEvent) => {
    missing = true;
    reportClientError(event.payload, 'window');
  };
  target.addEventListener('vite:preloadError', onPreloadError);
  // The page shown is the new one, and so is the URL. The search alone changes
  // as the user types in a list's search box: not then.
  const unsubscribe = router.subscribe('onResolved', ({ pathChanged }) => {
    if (pathChanged) {
      // A moment later: a form left behind no longer asks about its input.
      setTimeout(reloadIfFileIsMissing);
    }
  });
  return () => {
    target.removeEventListener('vite:preloadError', onPreloadError);
    unsubscribe();
  };
}
