import { sql } from 'drizzle-orm';
import { listQuery } from '../../core/http/list-query.js';
import { checkListViews } from './list-metadata.js';

describe('checkListViews', () => {
  const list = (sortable: boolean) =>
    listQuery({
      startsOn: { column: sql`starts_on`, type: 'date', ops: ['lt'], sortable },
      endsOn: { column: sql`ends_on`, type: 'date', ops: ['gte', 'isNull'] },
    });
  const timeline = { timeline: { start: 'startsOn', end: 'endsOn' } };

  it('refuses a timeline whose start does not sort: its rows come in that order', () => {
    expect(() => checkListViews('Trip', list(false), timeline)).toThrow(
      /timeline start "startsOn" must be sortable/,
    );
    expect(() => checkListViews('Trip', list(true), timeline)).not.toThrow();
  });
});
