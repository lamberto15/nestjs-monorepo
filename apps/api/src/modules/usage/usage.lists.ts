import { listQuery } from '../../core/http/list-query.js';
import { usageMeters } from './usage.tables.js';

/** What GET /usage/meters can be filtered and sorted by. */
export const METER_DAY_LIST = listQuery({
  meter: { column: usageMeters.meter, type: 'string', ops: ['eq', 'in'] },
  day: {
    column: usageMeters.day,
    type: 'date',
    ops: ['eq', 'gte', 'lte', 'between'],
    sortable: true,
  },
});
