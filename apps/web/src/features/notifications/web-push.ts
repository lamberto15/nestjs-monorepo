import { unwrap } from '@nestjs-monorepo/api-client';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/**
 * This browser's Web Push subscription
 * (apps/api/src/modules/notifications/README.md): the service worker
 * (vite-plugin-pwa, with public/push-sw.js) holds it; the API keeps it as a
 * device (`PUT /v1/devices`). The device's id is remembered here so "Disable on
 * this browser" removes the right one: the API never returns a token to match
 * it by.
 */
const DEVICE_KEY = 'web-push-device';

/** The service worker's registration, or undefined where push can't work (no worker, as under `vite dev`, or no Push API). */
export async function pushRegistration() {
  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    return undefined;
  }
  return navigator.serviceWorker.getRegistration();
}

export function rememberedDevice() {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

export function rememberDevice(id: string | null) {
  try {
    if (id) localStorage.setItem(DEVICE_KEY, id);
    else localStorage.removeItem(DEVICE_KEY);
  } catch {
    // Private mode or blocked storage: removing the row in the list still works.
  }
}

/** Registers the subscription as a `web` device, or refreshes it, and remembers it. */
export async function registerDevice(
  subscription: PushSubscription,
  name = browserName().slice(0, 100),
) {
  const device = await unwrap(
    api.PUT('/v1/devices', {
      body: {
        name,
        subscription: subscription.toJSON() as {
          endpoint: string;
          keys: { p256dh: string; auth: string };
        },
      },
    }),
  );
  rememberDevice(device.id);
}

// shortcut: fixed, under the API's default WEB_PUSH_DEVICE_RETENTION_DAYS (270);
// a deployment that keeps browsers for less than this needs it lower.
const RENEW_AFTER_MS = 30 * 86_400_000;

/**
 * Renews this browser's device when the app starts, as the API forgets one not
 * registered for long. Only while push is on here: still allowed, subscribed,
 * and its device still in the list (one removed there stays removed).
 */
async function renewDevice() {
  const id = rememberedDevice();
  if (!id) return false;
  const registration = await pushRegistration();
  if (!registration || Notification.permission !== 'granted') return false;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return false;
  const { items } = await unwrap(api.GET('/v1/devices'));
  const device = items.find((item) => item.id === id);
  if (!device) return false;
  if (Date.now() - Date.parse(device.lastSeenAt) < RENEW_AFTER_MS) return false;
  await registerDevice(subscription, device.name);
  return true;
}

/** Once per start of the signed-in app; `enabled` false while impersonating. */
export function useRenewPush(enabled: boolean) {
  useQuery({
    queryKey: ['messaging', 'web-push', 'renew'],
    queryFn: renewDevice,
    enabled,
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    // Nothing the person asked for: the next start tries again.
    meta: { errorToast: false },
  });
}

/** Drops this browser's push subscription only; the API's device row stays. */
export async function dropSubscription() {
  const registration = await pushRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
}

/** Unsubscribes this browser; its device row goes too unless `removed` already. */
export async function unsubscribe(removed?: string) {
  const id = rememberedDevice();
  await dropSubscription();
  if (id && id !== removed) {
    await unwrap(api.DELETE('/v1/devices/{id}', { params: { path: { id } } }));
  }
  rememberDevice(null);
}

/** "Firefox on Linux": what the device list shows for this browser. */
export function browserName(userAgent = navigator.userAgent) {
  const browser =
    [
      ['Edg/', 'Edge'],
      ['OPR/', 'Opera'],
      ['Firefox/', 'Firefox'],
      ['Chrome/', 'Chrome'],
      ['Safari/', 'Safari'],
    ].find(([token]) => userAgent.includes(token!))?.[1] ?? 'Browser';
  const os = [
    ['Android', 'Android'],
    ['iPhone', 'iOS'],
    ['iPad', 'iPadOS'],
    ['Mac OS X', 'macOS'],
    ['Windows', 'Windows'],
    ['Linux', 'Linux'],
  ].find(([token]) => userAgent.includes(token!))?.[1];
  return os ? `${browser} on ${os}` : browser;
}
