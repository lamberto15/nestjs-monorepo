import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import common from '@/locales/en/common.json';
import { getDateFilterLabel } from './data-table-utils';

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
});
