import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import '@nestjs-monorepo/ui/globals.css';
import { App, createApp } from '@/app';
import { initI18n } from '@/i18n';
import { listenForPreloadErrors } from '@/lib/preload-error';
import { listenForUncaughtErrors, rootErrorHandlers } from '@/lib/report-error';
// For its side effect: it must hear `beforeinstallprompt` from the first page
// load, not when the signed-in layout (the user menu) is loaded.
import '@/lib/pwa';

// From the first moment: an error before the app renders is reported too.
listenForUncaughtErrors();

const { queryClient, router } = createApp();
listenForPreloadErrors(router);
const i18n = await initI18n();

createRoot(document.getElementById('root')!, rootErrorHandlers).render(
  <StrictMode>
    <App router={router} queryClient={queryClient} i18n={i18n} />
  </StrictMode>,
);

// The service worker (vite-plugin-pwa): a new deploy's takes over at once
// (`skipWaiting` in vite.config.ts).
registerSW();
