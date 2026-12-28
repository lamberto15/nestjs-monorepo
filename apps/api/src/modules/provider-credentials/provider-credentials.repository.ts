import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, getColumns, isNull, or } from 'drizzle-orm';
import type { Database } from '../../core/database/database.js';
import { tenants } from '../../core/tenancy/tenancy.tables.js';
import { organizationalUnits } from '../../iam/organization/organization.tables.js';
import {
  providerCredentialDefaults as defaults,
  providerCredentials as credentials,
} from './provider-credentials.tables.js';

export type CredentialRow = typeof credentials.$inferSelect;
type NewCredential = Omit<typeof credentials.$inferInsert, 'tenantId'>;

const { sealedFields: _sealed, ...shown } = getColumns(credentials);

/** The credentials' queries, in the tenant and the transaction of the caller. */
@Injectable()
export class ProviderCredentialsRepository {
  constructor(@InjectTransaction() private readonly db: Database) {}

  /** Every credential without its secrets. */
  list() {
    return this.db
      .select(shown)
      .from(credentials)
      .orderBy(asc(credentials.kind), asc(credentials.name));
  }

  listDefaults() {
    return this.db.select().from(defaults);
  }

  async findById(id: string): Promise<CredentialRow | undefined> {
    const [row] = await this.db
      .select()
      .from(credentials)
      .where(eq(credentials.id, id));
    return row;
  }

  async hasKind(kind: string) {
    const [row] = await this.db
      .select({ id: credentials.id })
      .from(credentials)
      .where(eq(credentials.kind, kind))
      .limit(1);
    return row !== undefined;
  }

  /** The credentials of one provider, their secrets included. */
  ofProvider(kind: string, provider: string): Promise<CredentialRow[]> {
    return this.db
      .select()
      .from(credentials)
      .where(
        and(eq(credentials.kind, kind), eq(credentials.provider, provider)),
      );
  }

  /** The unit's own choice for the kind, else the tenant's. */
  async defaultFor(
    kind: string,
    unitId: string | null,
  ): Promise<CredentialRow | undefined> {
    const [row] = await this.db
      .select({ credential: credentials })
      .from(defaults)
      .innerJoin(credentials, eq(credentials.id, defaults.credentialId))
      .where(
        and(
          eq(defaults.kind, kind),
          or(
            isNull(defaults.unitId),
            unitId ? eq(defaults.unitId, unitId) : undefined,
          ),
        ),
      )
      // Ascending puts nulls, the tenant's own, last.
      .orderBy(asc(defaults.unitId))
      .limit(1);
    return row?.credential;
  }

  async insert(values: NewCredential) {
    await this.db.insert(credentials).values(values);
  }

  async update(id: string, values: Partial<NewCredential>) {
    await this.db.update(credentials).set(values).where(eq(credentials.id, id));
  }

  async delete(id: string) {
    const [row] = await this.db
      .delete(credentials)
      .where(eq(credentials.id, id))
      .returning(shown);
    return row;
  }

  async setDefault(kind: string, unitId: string | null, credentialId: string) {
    await this.db
      .insert(defaults)
      .values({ kind, unitId, credentialId })
      .onConflictDoUpdate({
        target: [defaults.tenantId, defaults.kind, defaults.unitId],
        set: { credentialId, updatedAt: new Date() },
      });
  }

  async clearDefault(kind: string, unitId: string | null) {
    const [row] = await this.db
      .delete(defaults)
      .where(
        and(
          eq(defaults.kind, kind),
          unitId ? eq(defaults.unitId, unitId) : isNull(defaults.unitId),
        ),
      )
      .returning();
    return row;
  }

  /** How its last use went, or a test of it, which is no use: `error` null when it worked. The row's own dates stay. */
  async recordResult(id: string, error: string | null, used: boolean) {
    const now = new Date();
    await this.db
      .update(credentials)
      .set({
        ...(used && { lastUsedAt: now }),
        lastError: error,
        lastErrorAt: error === null ? null : now,
        updatedAt: credentials.updatedAt,
      })
      .where(eq(credentials.id, id));
  }

  async unitExists(unitId: string) {
    const [row] = await this.db
      .select({ id: organizationalUnits.id })
      .from(organizationalUnits)
      .where(eq(organizationalUnits.id, unitId));
    return row !== undefined;
  }

  async tenantIdBySlug(slug: string) {
    const [row] = await this.db
      .select({ id: tenants.id })
      .from(tenants)
      .where(eq(tenants.slug, slug));
    return row?.id;
  }
}
