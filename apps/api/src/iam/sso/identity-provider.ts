import type { ssoConnections } from './sso.tables.js';

/**
 * The provider a connection points at: a subject is the same person only
 * there. An OAuth 2.0 one names no issuer: where its user info is, and
 * which field is the subject.
 */
export function identityProviderOf(
  connection: typeof ssoConnections.$inferSelect,
) {
  const { protocol, issuer, idpEntityId, userinfoEndpoint, mapping } =
    connection;
  if (protocol === 'saml') {
    return idpEntityId;
  }
  if (protocol === 'oidc') {
    // As openid-client compares issuers: with or without a bare host's `/`.
    return new URL(issuer!).href;
  }
  const subject = [mapping!.root, mapping!.subject].filter(Boolean).join('.');
  return `${new URL(userinfoEndpoint!).host} ${subject}`;
}
