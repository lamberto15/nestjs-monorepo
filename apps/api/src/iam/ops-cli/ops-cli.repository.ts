import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { tenants } from '../../core/tenancy/tenancy.tables.js';
import { users } from '../auth/auth.tables.js';

/** The tenants and accounts a command names: global tables, read in the caller's scope (none). */
@Injectable()
export class OpsCliRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  async tenant(where: { id: string } | { slug: string }) {
    const [found] = await this.db
      .select()
      .from(tenants)
      .where(
        'id' in where ? eq(tenants.id, where.id) : eq(tenants.slug, where.slug),
      );
    return found;
  }

  async tenantIds() {
    const rows = await this.db.select({ id: tenants.id }).from(tenants);
    return rows.map((row) => row.id);
  }

  async account(email: string) {
    const [user] = await this.db
      .select({ id: users.id, name: users.name, active: users.active })
      .from(users)
      .where(eq(users.email, email));
    return user;
  }
}
