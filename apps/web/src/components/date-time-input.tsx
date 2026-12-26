import { FieldDescription } from '@nestjs-monorepo/ui/components/field';
import { Input } from '@nestjs-monorepo/ui/components/input';
import { useId, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { useTimeZone } from '@/lib/date-time';
import { browserTimeZone } from '@/lib/link-token';

/**
 * A date and time typed on the clock of the user's time zone, the one it is
 * then shown in (`useDateTimeFormat()`): the browser's own input, which knows
 * no zone, and the zone's name under it when it is not the computer's. The
 * value is the input's text: `fromLocalInput(text, useTimeZone())` is its
 * instant, `toLocalInput()` the way back (lib/days.ts).
 */
export function DateTimeInput(
  props: Omit<ComponentProps<typeof Input>, 'type' | 'max'>,
) {
  const { t } = useTranslation();
  const zone = useTimeZone();
  const zoneId = useId();
  const named = zone !== undefined && zone !== browserTimeZone();
  return (
    <>
      <Input
        {...props}
        type="datetime-local"
        // Keeps the year to four digits.
        max="9999-12-31T23:59"
        aria-describedby={
          [props['aria-describedby'], named && zoneId]
            .filter(Boolean)
            .join(' ') || undefined
        }
      />
      {named && (
        <FieldDescription id={zoneId}>
          {t('form.timeZone', { zone: zone.replaceAll('_', ' ') })}
        </FieldDescription>
      )}
    </>
  );
}
