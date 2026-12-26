import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** RFC 7636: `S256`, the base64url SHA-256 of the verifier (43 characters). */
export const codeChallenge = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .describe(
    'PKCE (RFC 7636, S256): the base64url SHA-256 of a `codeVerifier` the app keeps for POST /auth/token/exchange.',
  );

/** RFC 6749 §4.1.1: the app's `state`, handed back as it was given (the package's limit: 512 printable ASCII). */
export const nativeState = z
  .string()
  .regex(/^[\x21-\x7e]{1,512}$/)
  .describe(
    "The app's own value, added to `redirectUri` with `code` or `error`, to tie the answer to its request (RFC 6749 §10.12).",
  );

/**
 * The login routes' native parameters (a provider's, a tenant's SSO): both,
 * or neither for a browser's login.
 */
export const nativeLoginQuery = {
  redirectUri: z
    .string()
    .max(2048)
    .optional()
    .describe(
      "A native app's: one of NATIVE_REDIRECT_URIS, where the sign-in ends with `?code=` (for POST /auth/token/exchange) or `?error=`, instead of a session in the browser. With `codeChallenge`.",
    ),
  codeChallenge: codeChallenge.optional(),
  state: nativeState.optional(),
};

/** RFC 7636 §4.1: 43 to 128 unreserved characters. */
export const codeVerifier = z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/);

/** Whether `verifier` is the one `challenge` was made from (S256). */
export function verifiesChallenge(verifier: string, challenge: string) {
  const computed = Buffer.from(
    createHash('sha256').update(verifier).digest('base64url'),
  );
  const expected = Buffer.from(challenge);
  return (
    computed.length === expected.length && timingSafeEqual(computed, expected)
  );
}

/** `redirectUri` with `params` added to its query: where the system browser hands over to the app. */
export function nativeRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}
