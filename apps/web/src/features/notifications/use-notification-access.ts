import { useAttended } from '@/lib/attended';
import { useFeature, useMe } from '@/lib/features';
import { pollInterval } from '@/lib/realtime';

/**
 * What the notifications UI may do now. `poll`: the interval the inbox asks
 * again at (false while the socket keeps things current). `canChange`: false
 * while an administrator impersonates, since the API refuses read, read-all,
 * delete and the preferences then
 * (apps/api/src/modules/notifications/notifications.controller.ts).
 */
export function useNotificationAccess() {
  const realtime = useFeature('realtime');
  const me = useMe();
  const attended = useAttended();
  return {
    realtime,
    poll: !realtime && attended && pollInterval,
    canChange: !me?.user.impersonator,
  };
}
