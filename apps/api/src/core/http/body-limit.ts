import { BadRequestException, SetMetadata } from '@nestjs/common';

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

/** How many lists and objects a JSON body may nest in one another. */
const JSON_MAX_DEPTH = 100;
const [QUOTE, ESCAPE, LIST, LIST_END, OBJECT, OBJECT_END] =
  Buffer.from('"\\[]{}');

/**
 * Refuses JSON nested deeper than `JSON_MAX_DEPTH` with a 400, before it is
 * parsed. What walks a body later calls itself for each level (the
 * idempotency fingerprint, a schema of free JSON): 100 KB of brackets ran it
 * out of stack, a 500. Custom: neither JSON.parse nor the body parser has
 * such a limit.
 */
export function refuseDeepJson(json: Buffer) {
  let depth = 0;
  let inText = false;
  for (let i = 0; i < json.length; i++) {
    const byte = json[i];
    if (byte === QUOTE) inText = !inText;
    else if (inText) i += byte === ESCAPE ? 1 : 0;
    else if (byte === LIST_END || byte === OBJECT_END) depth--;
    else if ((byte === LIST || byte === OBJECT) && ++depth > JSON_MAX_DEPTH) {
      throw new BadRequestException(
        `The JSON body nests deeper than ${JSON_MAX_DEPTH} levels.`,
      );
    }
  }
}
