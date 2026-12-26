import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import common from '@/locales/en/common.json';
import { getDateFilterLabel, getFilterDateRange } from './data-table-utils';

describe('the label of a date filter', () => {
  it('says which end of a range is filled in', async () => {
    const i18n = i18next.createInstance();
    await i18n.init({
      lng: 'en',
      resources: { en: { translation: common } },
    });
    const label = (value: string[]) =>
      getDateFilterLabel(
        {
          id: 'createdAt',
          variant: 'date',
          operator: 'isBetween',
          value,
          filterId: 'createdAt-0',
        },
        i18n.t,
      );
    expect(label(['2026-01-05', ''])).toBe('From Jan 5, 2026');
    expect(label(['', '2026-01-10'])).toBe('Until Jan 10, 2026');
    expect(label(['2026-01-05', '2026-01-10'])).toBe(
      'Jan 5, 2026 - Jan 10, 2026',
    );
    expect(label(['', ''])).toBeUndefined();
  });

  it("shows a moment of a saved view in the user's time zone", () => {
    // Tokyo's midnight, which is no midnight in New York.
    const value = '2026-10-16T15:00:00.000Z';
    const filter = {
      id: 'createdAt',
      variant: 'date',
      operator: 'eq',
      value,
      filterId: 'createdAt-0',
    } as const;
    const t = i18next.t;
    expect(getDateFilterLabel(filter, t, 'Asia/Tokyo')).toBe('Oct 17, 2026');
    expect(getDateFilterLabel(filter, t, 'America/New_York')).toMatch(
      /^Oct 16, 2026.*11:00/,
    );
    // The calendar opens on the day the label says.
    expect(getFilterDateRange(value, 'Asia/Tokyo')[0]?.getDate()).toBe(17);
    expect(getFilterDateRange(value, 'America/New_York')[0]?.getDate()).toBe(
      16,
    );
    expect(getFilterDateRange('2026-99-99T00:00', 'Asia/Tokyo')[0]).toBe(
      undefined,
    );
  });
});
