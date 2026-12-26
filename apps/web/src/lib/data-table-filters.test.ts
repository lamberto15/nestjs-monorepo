import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchesFilter } from './data-table-filters';

describe('a date filter of a table that filters its own rows', () => {
  afterEach(() => vi.useRealTimers());

  // 23:30 on the 17th in New York, already the 18th in UTC and Manila.
  const late = '2026-10-18T03:30:00.000Z';
  const zone = 'America/New_York';
  const on = (
    operator: 'eq' | 'lt' | 'lte' | 'gt' | 'gte',
    value: string,
    cell = late,
  ) => matchesFilter(cell, { variant: 'date', operator, value }, zone);

  it("cuts the days in the user's time zone", () => {
    expect(on('eq', '2026-10-17')).toBe(true);
    expect(on('eq', '2026-10-18')).toBe(false);
    expect(on('lte', '2026-10-17')).toBe(true);
    expect(on('gt', '2026-10-17')).toBe(false);
    expect(on('lt', '2026-10-18')).toBe(true);
    expect(on('gte', '2026-10-18')).toBe(false);
    // A calendar date is its own day everywhere.
    expect(on('eq', '2026-10-17', '2026-10-17')).toBe(true);
    expect(
      matchesFilter(
        late,
        {
          variant: 'dateRange',
          operator: 'isBetween',
          value: ['2026-10-17', '2026-10-17'],
        },
        zone,
      ),
    ).toBe(true);
    expect(on('eq', 'no date')).toBe(false);
  });

  it("counts from the user's today", () => {
    vi.useFakeTimers({ now: new Date(late) });
    const within = (value: string, cell: string) =>
      matchesFilter(
        cell,
        { variant: 'date', operator: 'isRelativeToToday', value },
        zone,
      );
    expect(within('0 days', '2026-10-17T05:00:00.000Z')).toBe(true);
    expect(within('0 days', '2026-10-18T05:00:00.000Z')).toBe(false);
    expect(within('1 weeks', '2026-10-24')).toBe(true);
    expect(within('1 weeks', '2026-10-30')).toBe(true);
    expect(within('1 weeks', '2026-10-31')).toBe(false);
  });
});
