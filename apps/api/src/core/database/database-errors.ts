/**
 * What went wrong with a query, for the layer that answers the caller:
 *
 * - `unique_violation`: a unique index or constraint refused the row (23505).
 * - `foreign_key_violation`: a foreign key refused the change, a row still
 *   refers to the one deleted or the one referred to is missing (23503, and
 *   23001 for an `ON DELETE RESTRICT` key).
 * - `pool_exhausted`: no free connection within DATABASE_POOL_TIMEOUT_MS.
 * - `statement_timeout`: PostgreSQL cancelled the statement after
 *   DATABASE_STATEMENT_TIMEOUT_MS (57014), or didn't answer at all by then.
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
};

/**
 * The kind of a database error, or undefined for any other error. Drizzle
 * wraps the driver's error (DrizzleQueryError, the original in `cause`), so
 * the chain is searched.
 */
export function databaseErrorKind(
  error: unknown,
): DatabaseErrorKind | undefined {
  for (let e = error, depth = 0; e && depth < 5; depth++) {
    const { message, code, cause } = e as {
      message?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    if (typeof code === 'string' && BY_SQLSTATE[code]) {
      return BY_SQLSTATE[code];
    }
    // node-postgres says these in its message only.
    if (typeof message === 'string') {
      if (message.includes('timeout exceeded when trying to connect')) {
        return 'pool_exhausted';
      }
      if (message === 'Query read timeout') return 'statement_timeout';
    }
    e = cause;
  }
  return undefined;
}
