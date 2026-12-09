import type { AuthenticationModuleOptions } from '@nestjs/authentication';

/**
 * @nestjs/authentication's session cookie, named here and handed to it as
 * `session.cookieName`: the same name the package picks by default
 * (`__Host-sid` when Secure), so no session is lost.
 *
 * Custom: since 1.0.0 the package keeps reading and clearing its cookie
 * internal (`SessionService.tokenFrom()`, `clearCookie()`), and a guard
 * that keys on a pending session (captcha), one that refuses the cookie
 * (MCP) and the sign-ins that discard the session a package flow made
 * (a native app's) still need both.
 */
export function sessionCookie(secure: boolean) {
  const name = secure ? '__Host-sid' : 'sid';
  return {
    name,
    /** As the package clears it on sign-out. */
    clear: () =>
      `${name}=; Max-Age=0; Path=/; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax`,
    /** The session token in a `Cookie` header, or a `Set-Cookie` value. */
    read(header: string | undefined) {
      for (const part of (header ?? '').split(';')) {
        const eq = part.indexOf('=');
        // Only space and tab, as browsers strip (RFC 6265 §5.2), so a planted `\xA0__Host-sid` is not this one.
        if (
          eq !== -1 &&
          part.slice(0, eq).replace(/^[ \t]+|[ \t]+$/g, '') === name
        ) {
          const token = part.slice(eq + 1).replace(/^[ \t]+|[ \t]+$/g, '');
          return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
        }
      }
      return undefined;
    },
  };
}

/** The session cookie the package was configured with (AuthModule sets it from SESSION_COOKIE_SECURE). */
export const sessionCookieOf = (options: AuthenticationModuleOptions) =>
  sessionCookie(options.session?.cookie?.secure ?? true);
