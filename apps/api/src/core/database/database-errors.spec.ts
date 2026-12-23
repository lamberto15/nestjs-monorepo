import { DrizzleQueryError } from 'drizzle-orm';
import { connectionError, databaseErrorKind } from './database-errors.js';

const pgError = (code: string) => Object.assign(new Error('pg'), { code });
const wrapped = (cause: unknown) =>
  new Error('Failed query: insert …', { cause });

describe('databaseErrorKind', () => {
  it.each([
    ['23505', 'unique_violation'],
    ['23503', 'foreign_key_violation'],
    ['23001', 'foreign_key_violation'],
    ['57014', 'statement_timeout'],
    ['25006', 'read_only'],
    ['22P02', 'invalid_text'],
    ['22021', 'invalid_text'],
    ['22P05', 'invalid_text'],
    ['22003', 'invalid_text'],
    ['22008', 'invalid_text'],
    ['40P01', 'deadlock'],
    ['40001', 'serialization_failure'],
    ['53300', 'connection_lost'],
    ['57P01', 'connection_lost'],
  ])("reads SQLSTATE %s as %s, also inside Drizzle's wrapper", (code, kind) => {
    expect(databaseErrorKind(pgError(code))).toBe(kind);
    expect(databaseErrorKind(wrapped(pgError(code)))).toBe(kind);
  });

  it('recognizes an exhausted pool by its message', () => {
    const error = new Error('timeout exceeded when trying to connect');
    expect(databaseErrorKind(wrapped(error))).toBe('pool_exhausted');
  });

  it('recognizes an answer that never came by its message', () => {
    const error = new Error('Query read timeout');
    expect(databaseErrorKind(wrapped(error))).toBe('connection_lost');
  });

  it('tells a lost connection from a network error of something else', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    expect(
      databaseErrorKind(new DrizzleQueryError('select 1', undefined, refused)),
    ).toBe('connection_lost');
    expect(
      databaseErrorKind(
        wrapped(new Error('Connection terminated unexpectedly')),
      ),
    ).toBe('connection_lost');
    expect(databaseErrorKind(connectionError(refused))).toBe('connection_lost');
    expect(
      databaseErrorKind(new TypeError('fetch failed', { cause: refused })),
    ).toBeUndefined();
  });

  it('is undefined for any other error', () => {
    expect(databaseErrorKind(pgError('42P01'))).toBeUndefined();
    expect(databaseErrorKind(new Error('boom'))).toBeUndefined();
    expect(databaseErrorKind(undefined)).toBeUndefined();
    expect(databaseErrorKind('text')).toBeUndefined();
  });
});
