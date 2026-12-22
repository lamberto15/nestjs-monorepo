import { useEffect, useState } from 'react';
import { INPUT_EVENTS } from '@/lib/refresh-on-input';

/** How long after the user's last input a page still counts as used. */
export const ATTENDED_MS = 2 * 60_000;

/**
 * Whether the user did something lately: what a timer that asks the API waits
 * on (`refetchInterval: attended && ms`). The API counts every request as
 * activity, so a poll of an unattended tab would keep it signed in for ever.
 * A hidden tab is TanStack Query's: it doesn't poll one.
 */
export function useAttended(): boolean {
  const [attended, setAttended] = useState(true);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const onInput = () => {
      setAttended(true);
      clearTimeout(timer);
      timer = setTimeout(() => setAttended(false), ATTENDED_MS);
    };
    onInput();
    for (const event of INPUT_EVENTS) {
      window.addEventListener(event, onInput, { passive: true });
    }
    return () => {
      clearTimeout(timer);
      for (const event of INPUT_EVENTS) {
        window.removeEventListener(event, onInput);
      }
    };
  }, []);
  return attended;
}
