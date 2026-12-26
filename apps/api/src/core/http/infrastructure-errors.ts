import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { databaseErrorKind } from '../database/database-errors.js';
import { queueUnavailable } from '../queues/queue-errors.js';

const overloaded = (code: string, message: string, cause: unknown) =>
  new HttpException(
    { message, code, retryAfter: 1 },
    HttpStatus.SERVICE_UNAVAILABLE,
    { cause },
  );

/**
 * The overload errors of the database and the queue as 503 problems with
 * Retry-After, not 500s: the request was fine, the service could not take it
 * in time, had no database to do it with, or took back what it had done of it
 * (a deadlock). Clients and load balancers retry. A connection lost under way
 * may have saved the change: its text says to look first. A unique violation
 * no service mapped to its own code is a 409 `conflict`: two requests raced for
 * the same key, and the index decided (a service maps it where it can say more).
 * So is a foreign key's: what the request names does not exist, or was deleted
 * while it ran, or what it deletes was just put to use.
 * A value the database can't read as its column's type (bodies and queries
 * are validated first, so most often a malformed id in the path, but also
 * an enum, number or JSON text that got past validation) is a 400
 * `invalid_value`.
 */
export function infrastructureError(error: unknown) {
  switch (databaseErrorKind(error)) {
    case 'invalid_text':
      return new BadRequestException(
        {
          code: 'invalid_value',
          message: 'A value in the request is not valid for its field.',
        },
        { cause: error },
      );
    case 'unique_violation':
      return new ConflictException(
        {
          code: 'conflict',
          message: 'It conflicts with one that already exists.',
        },
        { cause: error },
      );
    case 'foreign_key_violation':
      return new ConflictException(
        {
          code: 'conflict',
          message:
            'Something it refers to does not exist, or is still in use: reload and try again.',
        },
        { cause: error },
      );
    case 'deadlock':
    case 'serialization_failure':
    case 'pool_exhausted':
      return overloaded(
        'database_busy',
        'The service is busy: try again shortly.',
        error,
      );
    case 'connection_lost':
      return overloaded(
        'database_busy',
        'The service could not be reached. If you were saving, check whether it was saved before you try again.',
        error,
      );
    case 'statement_timeout':
      return overloaded(
        'database_timeout',
        'The request took too long: try again, or narrow it (filters, a smaller page).',
        error,
      );
    default:
      return queueUnavailable(error);
  }
}
