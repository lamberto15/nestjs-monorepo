import { SetMetadata } from '@nestjs/common';

/**
 * How large a request body may be, and what that leaves a text field.
 *
 * A JSON body over `JSON_BODY_LIMIT` is refused before validation with 413
 * `payload_too_large` (the body parser; the problem-details filter names
 * it). The limit is a byte count clients can't see in the OpenAPI document,
 * so each text field carries its own `maxLength` under it: a field of
 * `MAX_TEXT_LENGTH` characters fits the limit in any script (UTF-8 takes at
 * most 3 bytes per UTF-16 unit: 90 000 bytes), with room for the rest of the
 * body.
 */

/** The JSON body limit in bytes (the parser's default, 100 KB, set explicitly in http-setup.ts). */
export const JSON_BODY_LIMIT = 100 * 1024;

/** The longest a text field of a body may be declared, in characters. */
export const MAX_TEXT_LENGTH = 30_000;

export const JSON_BODY_LIMIT_METADATA = Symbol('http.jsonBodyLimit');

/**
 * Overrides `JSON_BODY_LIMIT` (100 KB) for one controller or route handler —
 * higher for bulk endpoints (e.g. `@JsonBodyLimit('2mb')` or `2 * 1024 * 1024`)
 * or lower for tightly bounded ones. A compressed body is a 415 there.
 * Discovered by `setupHttp()` before the global JSON parser runs.
 */
export const JsonBodyLimit = (limit: number | string) =>
  SetMetadata(JSON_BODY_LIMIT_METADATA, limit);
