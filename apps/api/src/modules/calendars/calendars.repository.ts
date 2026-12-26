import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { asc, count, eq, sql } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { changedRow } from '../../core/database/changed-row.js';
import { MAX_CALENDARS } from './calendars.schemas.js';
import { businessCalendars } from './calendars.tables.js';

type NewCalendar = typeof businessCalendars.$inferInsert;

/** The business calendars' queries, in the caller's transaction and tenant. */
@Injectable()
export class CalendarsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async list() {
    return this.db
      .select()
      .from(businessCalendars)
      .orderBy(asc(businessCalendars.name))
      .limit(MAX_CALENDARS);
  }

  async findById(id: string) {
    const [row] = await this.db
      .select()
      .from(businessCalendars)
      .where(eq(businessCalendars.id, id));
    return row;
  }

  async count() {
    const [{ total } = { total: 0 }] = await this.db
      .select({ total: count() })
      .from(businessCalendars);
    return total;
  }

  async insert(values: NewCalendar) {
    const [row] = await this.db
      .insert(businessCalendars)
      .values(values)
      .returning();
    return row!;
  }

  /** `nextVersion`: counted in the statement, so two changes at once never share a version. */
  async update(id: string, values: Partial<NewCalendar>, nextVersion = false) {
    return changedRow(
      await this.db
        .update(businessCalendars)
        .set({
          ...values,
          ...(nextVersion && {
            version: sql`${businessCalendars.version} + 1`,
          }),
        })
        .where(eq(businessCalendars.id, id))
        .returning(),
    );
  }

  async delete(id: string) {
    changedRow(
      await this.db
        .delete(businessCalendars)
        .where(eq(businessCalendars.id, id))
        .returning({ id: businessCalendars.id }),
    );
  }
}
