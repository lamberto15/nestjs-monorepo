import { databaseErrorKind } from './database-errors.js';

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
    expect(databaseErrorKind(wrapped(error))).toBe('statement_timeout');
  });

  it('is undefined for any other error', () => {
    expect(databaseErrorKind(pgError('42P01'))).toBeUndefined();
    expect(databaseErrorKind(new Error('boom'))).toBeUndefined();
    expect(databaseErrorKind(undefined)).toBeUndefined();
    expect(databaseErrorKind('text')).toBeUndefined();
  });
});
