import {
  decryptXml,
  parseDomFromString,
  xpath,
} from '@node-saml/node-saml/lib/xml.js';
import { DOMParser, type Document, type Element } from '@xmldom/xmldom';

const DSIG = 'http://www.w3.org/2000/09/xmldsig#';
const XMLENC = 'http://www.w3.org/2001/04/xmlenc#';
const SAML_ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';
const XHTML = 'http://www.w3.org/1999/xhtml';

/** Signatures: RSA or ECDSA with SHA-2 (xml-crypto also takes RSA-SHA1, refused here). */
const SIGNATURE_ALGORITHMS = new Set([
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384',
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512',
]);

/** A signature's references' digests: SHA-2 only. */
const DIGEST_ALGORITHMS = new Set([
  'http://www.w3.org/2001/04/xmlenc#sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384',
  'http://www.w3.org/2001/04/xmlenc#sha512',
]);

/**
 * Encryption: AES (CBC, as most IdPs still send, or GCM) for the data,
 * RSA-OAEP for its key. RSA PKCS#1 v1.5 and 3DES are refused. CBC is safe
 * here only because the Response's signature is checked before anything is
 * decrypted (`wantAuthnResponseSigned`): a tampered ciphertext never
 * reaches the decryption, so there is no padding oracle.
 */
const ENCRYPTION_ALGORITHMS = new Set([
  'http://www.w3.org/2001/04/xmlenc#aes128-cbc',
  'http://www.w3.org/2001/04/xmlenc#aes256-cbc',
  'http://www.w3.org/2009/xmlenc11#aes128-gcm',
  'http://www.w3.org/2009/xmlenc11#aes256-gcm',
  'http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p',
  'http://www.w3.org/2009/xmlenc11#rsa-oaep',
]);

// Trimmed: some IdPs send a byte order mark or a line break first.
export const parse = (xml: string) =>
  new DOMParser({
    // A document that doesn't parse cleanly is refused, never repaired:
    // xmldom reports an unclosed tag as a mere warning.
    onError: (_level, message) => {
      throw new Error(message);
    },
  }).parseFromString(xml.trim(), 'text/xml');

// xmldom's types are the DOM's (lib "dom", referenced by its typings).
const elements = (root: Document | Element, ns: string, name: string) =>
  Array.from(root.getElementsByTagNameNS(ns, name));

/**
 * What an answer may hold. A real one has about 100 tags (two more for each
 * group, four where each is an attribute of its own) of 40 names, and SAML
 * ends an entity id at 1,024 characters.
 */
const MAX_TAGS = 2_000;
const MAX_TAG_NAMES = 100;
const MAX_ATTRIBUTES = 5_000;
const MAX_ATTRIBUTE_LENGTH = 1_024;
/** The tags one tag is in, itself and their attributes: about 25 in a real one. */
const MAX_AROUND = 100;
/** Tags in a Transforms, or in a Transform: SAML has two, and one. */
const MAX_TRANSFORMS = 2;
/** Characters in canonical form: a real answer that fills the form fits. */
const MAX_WRITTEN = 600_000;

/**
 * Why an answer, or its assertion once decrypted, is refused before
 * node-saml reads it, or undefined when it isn't. Anyone can post one, and
 * node-saml reads the whole of it to find what was signed: its time grows
 * with the product of these numbers, to minutes for a document made to be
 * slow. The parser above stays fast.
 */
export function checkXmlSize(xml: string): string | undefined {
  // In the text, so that comments count too.
  if (xml.split('<').length > MAX_TAGS) {
    return 'too_large';
  }
  let document: Document;
  try {
    document = parse(xml);
  } catch {
    return 'not_xml';
  }
  if (document.doctype) {
    return 'doctype_not_allowed';
  }
  const tags = Array.from(document.getElementsByTagName('*'));
  const attributes = tags.flatMap((tag) => Array.from(tag.attributes));
  // node-saml decrypts twice: from the answer as sent, then as signed. Its
  // parser reads HTML in a way that lets the two differ: one would go unmeasured.
  if (attributes.some(({ value }) => value === XHTML)) {
    return 'html_not_allowed';
  }
  // Each tag comes after the one it is in.
  const around = new Map<unknown, number>();
  for (const tag of tags) {
    const outside = around.get(tag.parentNode) ?? 0;
    around.set(tag, outside + 1 + tag.attributes.length);
  }
  // The canonical form, which is what is signed, has a namespace at each use.
  const written = [
    xml,
    ...[...tags, ...attributes].map(({ namespaceURI }) => namespaceURI),
  ].join('');
  return new Set(tags.map((tag) => tag.nodeName)).size > MAX_TAG_NAMES ||
    attributes.length > MAX_ATTRIBUTES ||
    attributes.some(({ value }) => value.length > MAX_ATTRIBUTE_LENGTH) ||
    Math.max(...around.values()) > MAX_AROUND ||
    // By name alone: xml-crypto runs those of any namespace.
    tags.some(
      ({ localName, children }) =>
        /^Transforms?$/.test(localName ?? '') &&
        children.length > MAX_TRANSFORMS,
    ) ||
    written.length > MAX_WRITTEN ||
    // And a quote as `&quot;`.
    written.replace(/[&<>"\r\n\t]/g, '&quot;').length > MAX_WRITTEN
    ? 'too_large'
    : undefined;
}

/**
 * The encrypted assertion of an answer whose signature was checked (no
 * decryption oracle), to be measured too. With node-saml's own functions, so
 * that it is the one node-saml will read: the parser above can find another
 * in the same text.
 */
export async function decryptAssertion(responseXml: string, key: string) {
  const [assertion] = xpath.selectElements(
    await parseDomFromString(responseXml),
    "/*[local-name()='Response']/*[local-name()='EncryptedAssertion']",
  );
  // oxlint-disable-next-line typescript/no-base-to-string -- xmldom's writes the XML
  return decryptXml(assertion.toString(), key);
}

/**
 * Why a SAML document's cryptography falls short of what this app accepts,
 * or undefined when it doesn't (README.md, "What is checked"). Run on
 * what node-saml already verified, for what it lets through: SHA-1
 * signatures and digests (xml-crypto 6 still accepts them), and weak
 * encryption. Read with a namespace-aware parser (no pattern matching on
 * XML text); an algorithm not on the lists is refused, so anything
 * unexpected fails closed. `signed`: the document must carry a signature.
 *
 * Custom: node-saml and xml-crypto take no list of allowed algorithms for
 * verification (xml-crypto's own maps are global and include SHA-1).
 */
export function checkXmlAlgorithms(
  xml: string,
  { signed }: { signed: boolean },
): string | undefined {
  if (!xml) {
    return signed ? 'no_document' : undefined;
  }
  let document: Document;
  try {
    document = parse(xml);
  } catch {
    return 'unparsable';
  }
  const signatures = elements(document, DSIG, 'Signature');
  if (signed && signatures.length === 0) {
    return 'unsigned';
  }
  for (const signature of signatures) {
    for (const method of elements(signature, DSIG, 'SignatureMethod')) {
      const algorithm = method.getAttribute('Algorithm') ?? '';
      if (!SIGNATURE_ALGORITHMS.has(algorithm)) {
        return `signature:${algorithm}`;
      }
    }
    for (const reference of elements(signature, DSIG, 'Reference')) {
      for (const digest of elements(reference, DSIG, 'DigestMethod')) {
        const algorithm = digest.getAttribute('Algorithm') ?? '';
        if (!DIGEST_ALGORITHMS.has(algorithm)) {
          return `digest:${algorithm}`;
        }
      }
    }
  }
  // OAEP's own DigestMethod (inside an EncryptionMethod) may be SHA-1: it
  // is a mask function's hash there, not a signature's.
  for (const method of elements(document, XMLENC, 'EncryptionMethod')) {
    const algorithm = method.getAttribute('Algorithm') ?? '';
    if (!ENCRYPTION_ALGORITHMS.has(algorithm)) {
      return `encryption:${algorithm}`;
    }
  }
  return undefined;
}

/** Whether the Response carries its assertion encrypted (`EncryptedAssertion`). */
export function hasEncryptedAssertion(responseXml: string) {
  try {
    return (
      elements(parse(responseXml), SAML_ASSERTION, 'EncryptedAssertion')
        .length === 1
    );
  } catch {
    return false;
  }
}
