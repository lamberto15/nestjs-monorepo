import { describe, expect, it } from 'vitest';
import type { ColumnFilterItem } from '@/lib/data-table-types';
import { normalizeColumnFilter } from '@/lib/data-table-utils';
import { listParams, type ListField } from '@/lib/list-query';
import { UnshowableView, viewState, type ViewContext } from './view-state';

const fields = [
  { name: 'title', type: 'string', operators: ['contains', 'eq'] },
  { name: 'status', type: 'enum', operators: ['eq', 'in', 'isNull'] },
  { name: 'createdAt', type: 'datetime', operators: ['lt', 'gte', 'between'] },
  { name: 'custom.region', type: 'enum', operators: ['eq', 'in'] },
] as unknown as ListField[];

const context: ViewContext = {
  filterable: {
    title: {
      variant: 'text',
      type: 'string',
      operators: ['iLike', 'eq', 'isEmpty'],
    },
    status: {
      variant: 'multiSelect',
      type: 'enum',
      operators: ['inArray', 'isEmpty', 'isNotEmpty'],
    },
    createdAt: {
      variant: 'date',
      type: 'datetime',
      operators: ['eq', 'ne', 'lt', 'gte', 'isBetween'],
    },
  },
  sortable: new Set(['title', 'createdAt']),
  fieldOperators: Object.fromEntries(fields.map((f) => [f.name, f.operators])),
};

const item = (over: Partial<ColumnFilterItem>): ColumnFilterItem => ({
  id: 'title',
  variant: 'text',
  operator: 'iLike',
  value: 'report',
  filterId: 'x-0',
  ...over,
});

describe('viewState', () => {
  // What the table saves is what applying it gives back.
  it.each([
    ['a text filter', [item({})]],
    [
      'a list',
      [
        item({
          id: 'status',
          variant: 'multiSelect',
          operator: 'inArray',
          value: ['draft', 'published'],
        }),
      ],
    ],
    [
      'an empty check',
      [
        item({
          id: 'status',
          variant: 'multiSelect',
          operator: 'isEmpty',
          value: '',
        }),
      ],
    ],
    [
      'a day (eq)',
      [
        item({
          id: 'createdAt',
          variant: 'date',
          operator: 'eq',
          value: '2026-10-17',
        }),
      ],
    ],
    [
      'a day (ne)',
      [
        item({
          id: 'createdAt',
          variant: 'date',
          operator: 'ne',
          value: '2026-10-17',
        }),
      ],
    ],
    [
      'a range of days',
      [
        item({
          id: 'createdAt',
          variant: 'date',
          operator: 'isBetween',
          value: ['2026-10-01', '2026-10-17'],
        }),
      ],
    ],
    [
      'two filters',
      [
        item({}),
        item({
          id: 'createdAt',
          variant: 'date',
          operator: 'gte',
          value: '2026-10-01',
        }),
      ],
    ],
  ])('reads back %s', (_name, filters) => {
    const params = listParams(
      {
        page: 1,
        perPage: 20,
        sorting: [{ id: 'title', desc: true }],
        filters,
        joinOperator: 'and',
        q: 'hello',
      },
      fields,
    );
    const state = viewState(params, context);
    expect(state.filters.map(({ filterId: _f, ...rest }) => rest)).toEqual(
      filters.map(({ filterId: _f, ...rest }) => rest),
    );
    expect(state.sorting).toEqual([{ id: 'title', desc: true }]);
    expect(state.q).toBe('hello');
    expect(state.joinOperator).toBe('and');
  });

  // The days of the person who saved, as the moments they are.
  it.each([
    ['eq', '2026-10-17'],
    ['ne', '2026-10-17'],
    ['lt', '2026-10-17'],
    ['gte', '2026-10-17'],
    ['isBetween', ['2026-10-01', '2026-10-17']],
  ] as const)(
    'opens a date-time %s filter saved in another time zone',
    (operator, value) => {
      const zone = process.env.TZ;
      const query = (filters: ColumnFilterItem[]) =>
        listParams(
          { page: 1, perPage: 20, sorting: [], filters, joinOperator: 'and' },
          fields,
        ).filter;
      try {
        process.env.TZ = 'Asia/Tokyo';
        const saved = query([
          item({
            id: 'createdAt',
            variant: 'date',
            operator,
            value: value as string,
          }),
        ])!;
        process.env.TZ = 'America/New_York';
        const state = viewState({ filter: saved }, context);
        // As the table keeps it (hooks/use-data-table.ts normalizes).
        const kept = state.filters.map((f) =>
          normalizeColumnFilter(f, f.variant),
        );
        expect(query(kept)).toBe(saved);
      } finally {
        process.env.TZ = zone;
      }
    },
  );

  it("shows the days of the user's time zone, not the browser's", () => {
    const filters = [
      item({
        id: 'createdAt',
        variant: 'date',
        operator: 'isBetween',
        value: ['2026-03-01', '2026-03-08'],
      }),
    ];
    const timeZone = 'America/New_York';
    const saved = listParams(
      { page: 1, perPage: 20, sorting: [], filters, joinOperator: 'and' },
      fields,
      timeZone,
    );
    const opened = viewState(saved, { ...context, timeZone });
    expect(opened.filters[0]?.value).toEqual(['2026-03-01', '2026-03-08']);
  });

  it('opens a 23-hour day of another zone as the same moments', () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = 'Asia/Tokyo';
      // New York's spring change.
      const range = ['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'];
      const { filters } = viewState(
        {
          filter: JSON.stringify({
            and: [
              {
                and: [
                  { field: 'createdAt', op: 'gte', value: range[0] },
                  { field: 'createdAt', op: 'lt', value: range[1] },
                ],
              },
            ],
          }),
        },
        context,
      );
      const { filter } = listParams(
        { page: 1, perPage: 20, sorting: [], filters, joinOperator: 'and' },
        fields,
      );
      expect(filter).toContain(range[0]);
      expect(filter).toContain('2026-03-09T03:59:59.999Z');
    } finally {
      process.env.TZ = zone;
    }
  });

  it('keeps an OR group', () => {
    const params = listParams(
      {
        page: 1,
        perPage: 20,
        sorting: [],
        filters: [item({}), item({ operator: 'eq', value: 'x' })],
        joinOperator: 'or',
      },
      fields,
    );
    expect(viewState(params, context).joinOperator).toBe('or');
  });

  it('reads the flat filters, with their operators', () => {
    const state = viewState(
      { 'title.contains': 'report', status: 'draft', sort: '-createdAt' },
      context,
    );
    expect(state.filters).toMatchObject([
      { id: 'title', operator: 'iLike', value: 'report' },
      // The status control takes lists only: an eq is a list of one.
      { id: 'status', operator: 'inArray', value: ['draft'] },
    ]);
    expect(state.sorting).toEqual([{ id: 'createdAt', desc: true }]);
  });

  it.each([
    ['an unknown field', { nope: 'x' }],
    ['a sort on a column the table lacks', { sort: 'nope' }],
    [
      'an operator the control lacks',
      {
        filter: JSON.stringify({
          and: [{ field: 'title', op: 'startsWith', value: 'a' }],
        }),
      },
    ],
    [
      'an instant that is no day',
      {
        filter: JSON.stringify({
          and: [
            {
              field: 'createdAt',
              op: 'gte',
              value: '2026-10-17T10:20:00.000Z',
            },
          ],
        }),
      },
    ],
    [
      'flat filters beside an OR group',
      {
        filter: JSON.stringify({
          or: [{ field: 'title', op: 'contains', value: 'a' }],
        }),
        status: 'draft',
      },
    ],
    ['a filter that is not JSON', { filter: '{' }],
  ])('refuses %s rather than show it wrong', (_name, params) => {
    expect(() => viewState(params, context)).toThrow(UnshowableView);
  });
});
