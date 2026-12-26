/**
 * What went wrong with a query, for the layer that answers the caller:
 *
 * - `unique_violation`: a unique index or constraint refused the row (23505).
 * - `foreign_key_violation`: a foreign key refused the change, a row still
 *   refers to the one deleted or the one referred to is missing (23503, and
 *   23001 for an `ON DELETE RESTRICT` key).
 * - `pool_exhausted`: no free connection within DATABASE_POOL_TIMEOUT_MS.
 * - `connection_lost`: PostgreSQL is down, restarting (57P01 to 57P03), full
 *   (53300), out of reach, or silent for longer than a statement may take.
 *   What a write that was under way did is not known.
 * - `statement_timeout`: PostgreSQL cancelled the statement after
 *   DATABASE_STATEMENT_TIMEOUT_MS (57014).
 * - `read_only`: a write in a read-only transaction (25006): a frozen
 *   tenant's, or a break-glass read's (core/tenancy).
 * - `invalid_text`: a value PostgreSQL can't read as its column's type, or
 *   that the type can't hold: a malformed id in a path (`/notes/abc` against
 *   a uuid, 22P02), a NUL character in a text (22021, in jsonb 22P05), a
 *   number (22003) or a date (22008) out of range.
 * - `lock_timeout`: a lock was not to be had within `lock_timeout` (55P03);
 *   retryable from the start of the transaction.
 * - `deadlock`: PostgreSQL aborted one of two conflicting transactions
 *   (40P01); retryable from the start of the transaction.
 * - `serialization_failure`: a concurrent commit conflicted with this
 *   serializable or repeatable-read transaction (40001); retryable from the
 *   start of the transaction.
 */
export type DatabaseErrorKind =
  | 'unique_violation'
  | 'foreign_key_violation'
  | 'pool_exhausted'
  | 'connection_lost'
  | 'statement_timeout'
  | 'read_only'
  | 'invalid_text'
  | 'lock_timeout'
  | 'deadlock'
  | 'serialization_failure';

const BY_SQLSTATE: Record<string, DatabaseErrorKind> = {
  '23505': 'unique_violation',
  '23503': 'foreign_key_violation',
  '23001': 'foreign_key_violation',
  '57014': 'statement_timeout',
  '25006': 'read_only',
  '22P02': 'invalid_text',
  '22021': 'invalid_text',
  '22P05': 'invalid_text',
  '22003': 'invalid_text',
  '22008': 'invalid_text',
  '55P03': 'lock_timeout',
  '40P01': 'deadlock',
  '40001': 'serialization_failure',
  '53300': 'connection_lost',
  '57P01': 'connection_lost',
  '57P02': 'connection_lost',
  '57P03': 'connection_lost',
  '57P05': 'connection_lost',
};

/** The network's errors: the database's own only under a query of ours, as a provider's or a mail server's look the same. */
const NETWORK = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

/** node-postgres on a connection that ended under a query, was used after, or never answered. */
const NO_CONNECTION =
  /^(Connection terminated|Client has encountered a connection error|Query read timeout$)/;

/**
 * The error of a connection that could not be made. Drizzle wraps a query's,
 * not that of a transaction's connection, and a network error alone could be
 * any server's: this one says that it is the database's.
 */
export const connectionError = (error: unknown) =>
  NETWORK.has(String((error as { code?: unknown } | null)?.code))
    ? new Error('Connection terminated: PostgreSQL is out of reach', {
        cause: error,
      })
    : error;

/**
 * The kind of a database error, or undefined for any other error. Drizzle
 * wraps the driver's error (DrizzleQueryError, the original in `cause`), so
 * the chain is searched.
 */
export function databaseErrorKind(
  error: unknown,
): DatabaseErrorKind | undefined {
  let ofQuery = false;
  for (let e = error, depth = 0; e && depth < 5; depth++) {
    const { name, message, code, cause } = e as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    ofQuery ||= name === 'DrizzleQueryError';
    if (typeof code === 'string') {
      if (BY_SQLSTATE[code]) return BY_SQLSTATE[code];
      if (ofQuery && NETWORK.has(code)) return 'connection_lost';
    }
    // node-postgres says these in its message only.
    if (typeof message === 'string') {
      if (message.includes('timeout exceeded when trying to connect')) {
        return 'pool_exhausted';
      }
      if (NO_CONNECTION.test(message)) return 'connection_lost';
    }
    e = cause;
  }
  return undefined;
}
