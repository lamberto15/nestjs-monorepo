import { randomUUID } from 'node:crypto';
import { InjectTransaction } from '@nestjs-cls/transactional';
import { Injectable } from '@nestjs/common';
import {
  AuthenticationStorage,
  type RefreshTokenRecord,
  type RefreshTokenStore,
  type SessionRecord,
  type SessionStore,
} from '@nestjs/authentication';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  max,
  min,
  or,
  sql,
} from 'drizzle-orm';
import { deleteInBatches } from '../../core/database/batches.js';
import type { Database } from '../../core/database/database.js';
import {
  AUTH_EVENTS,
  type SessionEndedEvent,
  type SignInsEndedEvent,
  type TokenSessionEndedEvent,
} from './auth.events.js';
import { impersonatorOf, refreshTokens, sessions } from './auth.tables.js';
import { distinctTokenSessionIds, tokenSessionId } from './token-session.js';
import { UsersRepository } from './users.repository.js';

/**
 * Keeps browser sessions and refresh tokens in PostgreSQL, through Drizzle.
 * Every method that decides whether something works once is a single
 * conditional statement, so the guarantees hold with any number of API
 * instances. The stores of the other features (two-factor, magic links,
 * OIDC, email links) register as their own sources from their modules
 * (`AuthenticationStorage.registerSource()` takes parts).
 *
 * Queries join the current transaction (`@InjectTransaction()`); outside
 * one each statement commits by itself, as the package expects. What ends
 * a session or a token family is announced (`auth.session-ended`,
 * `auth.token-session-ended`) for the sockets it opened; the prune, the
 * sign-ins it ends (`auth.sign-ins-ended`).
 */

const ownedOrImpersonatedBy = (userId: string) =>
  or(
    eq(sessions.userId, userId),
    eq(impersonatorOf(sessions.metadata), userId),
  );

/** A session's sign-in (`metadata.sid`, createSession()); null before it was recorded. */
const sessionSid = sql<string | null>`${sessions.metadata} ->> 'sid'`;

/** What a deleted session's announcement needs. */
const endedSession = {
  id: sessions.id,
  userId: sessions.userId,
  sid: sessionSid,
};

@Injectable()
export class DrizzleAuthenticationStore
  implements SessionStore, RefreshTokenStore
{
  constructor(
    @InjectTransaction() private readonly db: Database,
    private readonly users: UsersRepository,
    private readonly events: EventEmitter2,
    storage: AuthenticationStorage,
  ) {
    storage.registerSource({ sessions: this, refreshTokens: this });
  }

  // Sessions

  // Prepared, as is all that every request asks: planning these queries
  // again each time took three times the database's time of running them.
  async getSession(id: string): Promise<SessionRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, id))
      .prepare()
      .execute();
    return (
      row && {
        ...withoutNulls(row),
        // Before SessionService moves it forward (touchSession): a tenant's
        // idle timeout is judged on the activity before this request.
        extra: { previousActiveAt: row.lastActiveAt },
      }
    );
  }

  // Every new session (a sign-in by any method; a rotation copies its
  // metadata) acts in a tenant: the user's last chosen, else the oldest
  // membership, unless the caller named one (a switch, an impersonation)
  // or none (null). And it belongs to a sign-in (`sid`), which a rotation
  // keeps: what outlives one session id, such as a push device, is tied to it.
  async createSession(record: SessionRecord): Promise<void> {
    // In place: the caller's record (the issued session) shows them too.
    if (record.metadata?.tenantId === undefined) {
      record.metadata = {
        ...record.metadata,
        tenantId: await this.users.defaultTenant(record.userId),
      };
    }
    if (record.metadata.sid === undefined) {
      record.metadata = { ...record.metadata, sid: randomUUID() };
    }
    await this.db.insert(sessions).values(record);
  }

  async touchSession(id: string, lastActiveAt: Date): Promise<void> {
    // Conditional: a session deleted by a sign-out stays deleted.
    await this.db
      .update(sessions)
      .set({ lastActiveAt })
      .where(and(eq(sessions.id, id), lt(sessions.lastActiveAt, lastActiveAt)))
      .prepare()
      .execute();
  }

  // Whether this call deleted it: of two rotations of a session, or a rotation and a sign-out, one wins.
  async deleteSession(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(sessions)
      .where(eq(sessions.id, id))
      .returning(endedSession);
    await this.sessionsEnded(deleted);
    return deleted.length > 0;
  }

  /**
   * The user's sessions, and those in which they act as someone else
   * (impersonation: stored under the member's id). `revokeAll()` lists and
   * deletes through these two, so signing out everywhere, a password change
   * or reset end an administrator's impersonations too; left running, one
   * would hand a fresh administrator session back when it stops.
   */
  async listUserSessions(userId: string): Promise<SessionRecord[]> {
    const rows = await this.db
      .select()
      .from(sessions)
      .where(ownedOrImpersonatedBy(userId));
    return rows.map(withoutNulls);
  }

  async deleteUserSessions(userId: string): Promise<void> {
    const deleted = await this.db
      .delete(sessions)
      .where(ownedOrImpersonatedBy(userId))
      .returning(endedSession);
    await this.sessionsEnded(deleted);
  }

  /** Deletes the sessions acting in a tenant (its deactivation, TenantsService), announced as any other. */
  async deleteTenantSessions(tenantId: string): Promise<void> {
    const deleted = await this.db
      .delete(sessions)
      .where(sql`${sessions.metadata} ->> 'tenantId' = ${tenantId}`)
      .returning(endedSession);
    await this.sessionsEnded(deleted);
  }

  // Refresh tokens

  async getRefreshToken(id: string): Promise<RefreshTokenRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, id));
    if (!row) {
      return undefined;
    }
    const { revoked: _, ...token } = row;
    return withoutNulls(token);
  }

  async saveRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.db.insert(refreshTokens).values(record);
  }

  /**
   * When the family's first token was made (its sign-in) and its latest
   * (its last refresh): what a tenant's session limits are judged on
   * (SessionLifetime). Undefined: no such family.
   */
  async refreshTokenFamilyBounds(familyId: string) {
    const [row] = await this.db
      .select({
        first: min(refreshTokens.createdAt),
        last: max(refreshTokens.createdAt),
      })
      .from(refreshTokens)
      .where(eq(refreshTokens.familyId, familyId));
    return row?.first && row.last
      ? { first: row.first, last: row.last }
      : undefined;
  }

  async markRefreshTokenUsed(id: string, at: Date): Promise<boolean> {
    // Conditional: of two refreshes with the same token, one updates the row.
    const updated = await this.db
      .update(refreshTokens)
      .set({ usedAt: at })
      .where(and(eq(refreshTokens.id, id), isNull(refreshTokens.usedAt)))
      .returning({ id: refreshTokens.id });
    return updated.length === 1;
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    // Only the rows not revoked yet: several uses of one spent token at the
    // same moment each end its family, and would deadlock on the others.
    const revoked = await this.db
      .update(refreshTokens)
      .set({ revoked: true })
      .where(
        and(
          eq(refreshTokens.familyId, familyId),
          eq(refreshTokens.revoked, false),
        ),
      )
      .returning({ sid: tokenSessionId });
    await this.tokenSessionsEnded(revoked);
  }

  async isRefreshTokenFamilyRevoked(familyId: string): Promise<boolean> {
    const revoked = await this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.familyId, familyId),
          eq(refreshTokens.revoked, true),
        ),
      )
      .limit(1);
    return revoked.length > 0;
  }

  async revokeUserRefreshTokens(userId: string): Promise<void> {
    // The families still live: those revoked before have nothing left to end.
    const revoked = await this.db
      .update(refreshTokens)
      .set({ revoked: true })
      .where(
        and(eq(refreshTokens.userId, userId), eq(refreshTokens.revoked, false)),
      )
      .returning({ sid: tokenSessionId });
    await this.tokenSessionsEnded(revoked);
  }

  /**
   * Whether the family whose access tokens carry this `sid` (tokenClaims())
   * was revoked. Not the package's: its access tokens live until they
   * expire. Who asks: `JwtAuth.familyRevoked()`.
   */
  async isTokenSessionRevoked(userId: string, sid: string): Promise<boolean> {
    const revoked = await this.db
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.userId, userId),
          eq(refreshTokens.revoked, true),
          eq(tokenSessionId, sid),
        ),
      )
      .limit(1);
    return revoked.length > 0;
  }

  /**
   * Deletes the sessions and refresh-token families that expired by `now`,
   * DELETE_BATCH rows a statement (core/database/batches.ts) (SessionPruneJob).
   * No session's end is announced: an expired session or family
   * authenticates nothing already, and its sockets were ended by their own
   * deadlines. The sign-ins that ended are, once per batch
   * (`auth.sign-ins-ended`, token families included): what they registered
   * (a push device) goes.
   * Returns how many rows went.
   */
  async pruneExpired(now: Date) {
    const prunedSessions = await deleteInBatches(async (limit) => {
      const expired = this.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(lte(sessions.expiresAt, now))
        .limit(limit);
      const deleted = await this.db
        .delete(sessions)
        .where(inArray(sessions.id, expired))
        .returning(endedSession);
      const sids = [...(await this.endedSignIns(deleted))];
      if (sids.length > 0) {
        await this.events.emitAsync(AUTH_EVENTS.signInsEnded, {
          sids,
        } satisfies SignInsEndedEvent);
      }
      return deleted.length;
    });
    const prunedFamilies = await deleteInBatches(async (limit) => {
      const expired = this.db
        .select({ id: refreshTokens.id })
        .from(refreshTokens)
        .where(lte(refreshTokens.familyExpiresAt, now))
        .limit(limit);
      const deleted = await this.db
        .delete(refreshTokens)
        .where(inArray(refreshTokens.id, expired))
        .returning({ sid: tokenSessionId });
      // A family expires as a whole: none of these sign-ins goes on.
      const sids = distinctTokenSessionIds(deleted);
      if (sids.length > 0) {
        await this.events.emitAsync(AUTH_EVENTS.signInsEnded, {
          sids,
        } satisfies SignInsEndedEvent);
      }
      return deleted.length;
    });
    return prunedSessions + prunedFamilies;
  }

  private async sessionsEnded(
    rows: { id: string; userId: string; sid: string | null }[],
  ) {
    const ended = await this.endedSignIns(rows);
    for (const { id, sid } of rows) {
      await this.events.emitAsync(AUTH_EVENTS.sessionEnded, {
        sessionId: id,
        ...(sid !== null && ended.has(sid) && { sid }),
      } satisfies SessionEndedEvent);
    }
  }

  /**
   * The sign-ins of these deleted sessions that have no session left, in one
   * query. A rotation saves its new session before it deletes the old one,
   * so its sign-in goes on.
   */
  private async endedSignIns(
    rows: { userId: string; sid: string | null }[],
  ): Promise<Set<string>> {
    const signIns = rows.filter(
      (row): row is { userId: string; sid: string } => row.sid !== null,
    );
    if (signIns.length === 0) return new Set();
    const left = await this.db
      .selectDistinct({ sid: sessionSid })
      .from(sessions)
      .where(
        and(
          // The user's index narrows it; a sid is one sign-in's.
          inArray(sessions.userId, [...new Set(signIns.map((r) => r.userId))]),
          inArray(
            sessionSid,
            signIns.map((r) => r.sid),
          ),
        ),
      );
    const living = new Set(left.map((row) => row.sid));
    return new Set(
      signIns.map((row) => row.sid).filter((sid) => !living.has(sid)),
    );
  }

  /** Each family's `sid` once (a family has a row per rotation). */
  private async tokenSessionsEnded(rows: { sid: string | null }[]) {
    for (const sid of distinctTokenSessionIds(rows)) {
      await this.events.emitAsync(AUTH_EVENTS.tokenSessionEnded, {
        sid,
      } satisfies TokenSessionEndedEvent);
    }
  }
}

/** A row without its NULL columns: the package's records leave optional fields out. */
export type WithoutNulls<T> = {
  [K in keyof T as null extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as null extends T[K] ? K : never]?: Exclude<T[K], null>;
};

export function withoutNulls<T extends object>(row: T): WithoutNulls<T> {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== null),
  ) as WithoutNulls<T>;
}
