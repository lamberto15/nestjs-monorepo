import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouteError } from '@/components/route-error';
import {
  listenForPreloadErrors,
  reloadIfFileIsMissing,
} from '@/lib/preload-error';
import { reloadForBuildUpdate } from '@/lib/sw-update';
import { renderComponent } from '@/test/render-component';

vi.mock('@/lib/sw-update', () => ({ reloadForBuildUpdate: vi.fn() }));

/** What Vite dispatches when a chunk of the build fails to load. */
const missingChunk = () => {
  const event = new Event('vite:preloadError', {
    cancelable: true,
  }) as VitePreloadErrorEvent;
  event.payload = new Error('Failed to fetch dynamically imported module');
  window.dispatchEvent(event);
  return event;
};

/** A router on /notes, with /invoices to go to. */
async function twoPages() {
  const root = createRootRoute();
  const page = (path: string) =>
    createRoute({ getParentRoute: () => root, path });
  const router = createRouter({
    routeTree: root.addChildren([page('/notes'), page('/invoices')]),
    history: createMemoryHistory({ initialEntries: ['/notes'] }),
  });
  await router.load();
  return router;
}

let router: Awaited<ReturnType<typeof twoPages>>;
let stop: () => void;
/** Goes there, and waits for the timer that navigation started. */
const goTo = async (href: string) => {
  await router.navigate({ href });
  await new Promise((resolve) => setTimeout(resolve));
};
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  sessionStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  router = await twoPages();
  stop = listenForPreloadErrors(router);
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(reloadForBuildUpdate).mockClear();
});

describe('a chunk of the build this tab started with is gone', () => {
  it('reloads once the user has gone to another page, not before', async () => {
    await goTo('/invoices');
    await goTo('/notes');
    // A link under the pointer. Not prevented: the import still fails, rather
    // than resolving to nothing.
    expect(missingChunk().defaultPrevented).toBe(false);
    // Typed in the page's search box, which keeps it in the URL.
    await goTo('/notes?q=typed');
    expect(reloadForBuildUpdate).not.toHaveBeenCalled();

    await goTo('/invoices');
    expect(reloadForBuildUpdate).toHaveBeenCalledOnce();

    // Still missing after the reload: no loop, the error shows.
    vi.advanceTimersByTime(5_000);
    missingChunk();
    await goTo('/notes');
    expect(reloadForBuildUpdate).toHaveBeenCalledOnce();
  });

  it('reloads at once when a part of the page shown was missing', async () => {
    vi.advanceTimersByTime(10 * 60_000);
    const error = missingChunk().payload;
    expect(reloadForBuildUpdate).not.toHaveBeenCalled();
    await renderComponent(createElement(RouteError, { error, reset: vi.fn() }));
    expect(reloadForBuildUpdate).toHaveBeenCalledOnce();
  });

  it('reloads again for a later deploy', async () => {
    missingChunk();
    await goTo('/invoices');
    vi.advanceTimersByTime(61_000);
    missingChunk();
    await goTo('/notes');
    expect(reloadForBuildUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps the guard in memory when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    // Well past the reloads the tests above left in this module's memory.
    vi.advanceTimersByTime(10 * 60_000);
    missingChunk();
    reloadIfFileIsMissing();
    reloadIfFileIsMissing();
    expect(reloadForBuildUpdate).toHaveBeenCalledOnce();
  });
});
