// A new build: a plain reload loads it (the service worker's navigations are
// network-only, and a new worker takes over at once: vite.config.ts).
export function reloadForBuildUpdate(): void {
  globalThis.location.reload();
}
