import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useMe } from '@/lib/features';

/**
 * The signed-in user's time zone: the profile's; undefined for the browser's.
 * The one zone a time is shown in, typed in and a day is cut by.
 */
export const useTimeZone = (): string | undefined =>
  useMe()?.user.timezone ?? undefined;

/**
 * Dates and times for the signed-in user: in their UI language and their
 * time zone, as `Intl` formats them. The function changes only when one of
 * the two does, so a table's columns may depend on it.
 */
export function useDateTimeFormat() {
  const { language } = useTranslation().i18n;
  const timeZone = useTimeZone();
  return useCallback(
    (
      value: string | null | undefined,
      style: 'date' | 'dateTime' | 'time' = 'dateTime',
    ) =>
      value
        ? new Intl.DateTimeFormat(language, {
            ...(style !== 'time' && { dateStyle: 'medium' }),
            ...(style === 'dateTime' && { timeStyle: 'short' }),
            ...(style === 'time' && { timeStyle: 'medium' }),
            timeZone,
          }).format(new Date(value))
        : '',
    [language, timeZone],
  );
}
