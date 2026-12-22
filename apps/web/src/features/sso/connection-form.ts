import { mappingOf, valuesOf } from './oauth2';
import type {
  Connection,
  ConnectionChanges,
  CreateConnectionBody,
} from './queries';

/** Whether the text is an absolute https or http URL. */
export function isUrl(value: string) {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** The check of a text field that can't be empty. */
export const required = (message: string) => ({
  onSubmit: ({ value }: { value: string }) =>
    value.trim() ? undefined : { message },
});

/** The check of a text field that needs a URL. */
export const requiredUrl = (message: string) => ({
  onSubmit: ({ value }: { value: string }) =>
    isUrl(value.trim()) ? undefined : { message },
});

/** The certificates a connection has now. */
const storedCertificates = (connection?: Connection) =>
  connection?.saml?.idpCertificates.map(({ pem }) => pem.trim()) ?? [];

/** What the connection dialog's form starts from: a connection's values, or a new one's. */
export function connectionValues(connection?: Connection) {
  const stored = storedCertificates(connection);
  return {
    protocol: connection?.protocol ?? 'oidc',
    name: connection?.name ?? '',
    enabled: connection?.enabled ?? false,
    jitProvisioning: connection?.jitProvisioning ?? false,
    issuer: connection?.oidc?.issuer ?? '',
    clientId: connection?.oidc?.clientId ?? '',
    clientSecret: '',
    // Where the SAML fields are imported from, never saved.
    metadataUrl: '',
    idpEntityId: connection?.saml?.idpEntityId ?? '',
    idpSsoUrl: connection?.saml?.idpSsoUrl ?? '',
    certificate: stored[0] ?? '',
    nextCertificate: stored[1] ?? '',
    allowIdpInitiated: connection?.saml?.allowIdpInitiated ?? false,
    ...valuesOf(connection),
    // The OAuth 2.0 client id is the OIDC one's field.
    ...(connection?.oauth2 ? { clientId: connection.oauth2.clientId } : {}),
  };
}
type ConnectionValues = ReturnType<typeof connectionValues>;

/** The certificates typed: one, or two during a key change. */
const typedCertificates = (values: ConnectionValues) =>
  [values.certificate, values.nextCertificate]
    .map((pem) => pem.trim())
    .filter(Boolean);

/** What a new connection sends: the fields of its protocol. */
export function createConnectionBody(
  values: ConnectionValues,
): CreateConnectionBody {
  const common = {
    name: values.name.trim(),
    enabled: values.enabled,
    jitProvisioning: values.jitProvisioning,
  };
  if (values.protocol === 'oidc') {
    return {
      ...common,
      protocol: 'oidc',
      issuer: values.issuer.trim(),
      clientId: values.clientId.trim(),
      clientSecret: values.clientSecret,
    };
  }
  if (values.protocol === 'oauth2') {
    return {
      ...common,
      protocol: 'oauth2',
      // The preset names the provider; the fields (which it filled and the
      // administrator may have edited) override it.
      ...(values.preset === 'custom'
        ? {}
        : { preset: { name: 'lark' as const, region: values.preset } }),
      authorizationEndpoint: values.authorizationEndpoint.trim(),
      tokenEndpoint: values.tokenEndpoint.trim(),
      userinfoEndpoint: values.userinfoEndpoint.trim(),
      clientId: values.clientId.trim(),
      ...(values.tokenEndpointAuthMethod === 'none' || !values.clientSecret
        ? {}
        : { clientSecret: values.clientSecret }),
      tokenEndpointAuthMethod: values.tokenEndpointAuthMethod,
      scopes: values.scopes,
      mapping: mappingOf(values),
    };
  }
  return {
    ...common,
    protocol: 'saml',
    idpEntityId: values.idpEntityId.trim(),
    idpSsoUrl: values.idpSsoUrl.trim(),
    idpCertificates: typedCertificates(values),
    allowIdpInitiated: values.allowIdpInitiated,
  };
}

/** What an edit sends: the fields of the connection's protocol, a secret only when one is typed. */
export function connectionChanges(
  connection: Connection,
  values: ConnectionValues,
): ConnectionChanges {
  const changes: ConnectionChanges = {
    name: values.name.trim(),
    enabled: values.enabled,
    jitProvisioning: values.jitProvisioning,
  };
  if (connection.protocol === 'oidc') {
    changes.issuer = values.issuer.trim();
    changes.clientId = values.clientId.trim();
    if (values.clientSecret) changes.clientSecret = values.clientSecret;
  } else if (connection.protocol === 'oauth2') {
    changes.clientId = values.clientId.trim();
    if (values.clientSecret) changes.clientSecret = values.clientSecret;
    changes.authorizationEndpoint = values.authorizationEndpoint.trim();
    changes.tokenEndpoint = values.tokenEndpoint.trim();
    changes.userinfoEndpoint = values.userinfoEndpoint.trim();
    changes.tokenEndpointAuthMethod = values.tokenEndpointAuthMethod;
    changes.scopes = values.scopes;
    changes.mapping = mappingOf(values);
  } else {
    changes.idpEntityId = values.idpEntityId.trim();
    changes.idpSsoUrl = values.idpSsoUrl.trim();
    changes.allowIdpInitiated = values.allowIdpInitiated;
    // The API replaces them all: sent only when edited here.
    const certificates = typedCertificates(values);
    if (certificates.join() !== storedCertificates(connection).join()) {
      changes.idpCertificates = certificates;
    }
  }
  return changes;
}

/** Whether these values name another provider: saving them unlinks people (apps/api/src/iam/sso/identity-provider.ts). */
export function isAnotherProvider(
  { oidc, saml, oauth2 }: Connection,
  values: ConnectionValues,
) {
  const part = (url: string, name: 'href' | 'host') =>
    isUrl(url.trim()) ? new URL(url.trim())[name] : url;
  const subject = (mapping: { root?: string; subject: string }) =>
    [mapping.root, mapping.subject].filter(Boolean).join('.');
  if (oidc) return part(values.issuer, 'href') !== part(oidc.issuer, 'href');
  if (saml) return values.idpEntityId.trim() !== saml.idpEntityId;
  return (
    !!oauth2 &&
    (part(values.userinfoEndpoint, 'host') !==
      part(oauth2.userinfoEndpoint, 'host') ||
      subject(mappingOf(values)) !== subject(oauth2.mapping))
  );
}
