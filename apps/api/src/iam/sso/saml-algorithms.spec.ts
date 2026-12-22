import {
  checkXmlAlgorithms,
  checkXmlSize,
  hasEncryptedAssertion,
} from './saml-algorithms.js';

const signed = (signature: string, digest: string) =>
  `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a">` +
  `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:SignedInfo>` +
  `<ds:SignatureMethod Algorithm="${signature}"/>` +
  `<ds:Reference URI="#_a"><ds:DigestMethod Algorithm="${digest}"/></ds:Reference>` +
  `</ds:SignedInfo></ds:Signature></saml:Assertion>`;

const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';

describe('checkXmlAlgorithms (SAML allowlist)', () => {
  it('accepts RSA-SHA256 with SHA-256 digests', () => {
    expect(
      checkXmlAlgorithms(signed(RSA_SHA256, SHA256), { signed: true }),
    ).toBeUndefined();
  });

  it('refuses SHA-1 signatures and digests', () => {
    expect(
      checkXmlAlgorithms(
        signed('http://www.w3.org/2000/09/xmldsig#rsa-sha1', SHA256),
        { signed: true },
      ),
    ).toBe('signature:http://www.w3.org/2000/09/xmldsig#rsa-sha1');
    expect(
      checkXmlAlgorithms(
        signed(RSA_SHA256, 'http://www.w3.org/2000/09/xmldsig#sha1'),
        { signed: true },
      ),
    ).toBe('digest:http://www.w3.org/2000/09/xmldsig#sha1');
  });

  it('refuses what it does not know, an entity-encoded value included (fails closed)', () => {
    expect(
      checkXmlAlgorithms(
        signed('http://www.w3.org/2000/09/xmldsig&#x23;rsa-sha1', SHA256),
        { signed: true },
      ),
    ).toBe('signature:http://www.w3.org/2000/09/xmldsig#rsa-sha1');
    expect(
      checkXmlAlgorithms(signed('urn:made-up', SHA256), { signed: true }),
    ).toBe('signature:urn:made-up');
  });

  it('wants a signature when asked, and a document that parses', () => {
    expect(checkXmlAlgorithms('<Assertion ID="_a"/>', { signed: true })).toBe(
      'unsigned',
    );
    expect(checkXmlAlgorithms('', { signed: true })).toBe('no_document');
    expect(checkXmlAlgorithms('<a><b></a>', { signed: false })).toBe(
      'unparsable',
    );
  });

  it("refuses RSA v1.5 key transport but not OAEP's own SHA-1", () => {
    const encrypted = (keyTransport: string) =>
      `<saml:EncryptedAssertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">` +
      `<xenc:EncryptedData xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">` +
      `<xenc:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/>` +
      `<ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><xenc:EncryptedKey>` +
      `<xenc:EncryptionMethod Algorithm="${keyTransport}"><ds:DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"/></xenc:EncryptionMethod>` +
      `</xenc:EncryptedKey></ds:KeyInfo></xenc:EncryptedData></saml:EncryptedAssertion>`;
    expect(
      checkXmlAlgorithms(
        encrypted('http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p'),
        { signed: false },
      ),
    ).toBeUndefined();
    expect(
      checkXmlAlgorithms(
        encrypted('http://www.w3.org/2001/04/xmlenc#rsa-1_5'),
        {
          signed: false,
        },
      ),
    ).toBe('encryption:http://www.w3.org/2001/04/xmlenc#rsa-1_5');
    expect(
      hasEncryptedAssertion(
        `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol">${encrypted('x')}</samlp:Response>`,
      ),
    ).toBe(true);
    expect(hasEncryptedAssertion(signed(RSA_SHA256, SHA256))).toBe(false);
  });
});

describe('checkXmlSize (what node-saml may read)', () => {
  const times = (count: number, write: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => write(index)).join('');

  it('refuses what node-saml would be slow on', () => {
    const reason = (content: string, attributes = '') =>
      checkXmlSize(`<r${attributes}>${content}</r>`);
    expect(reason('<a/>'.repeat(2_000))).toBe('too_large');
    expect(reason('<!---->'.repeat(2_000))).toBe('too_large');
    expect(reason(times(100, (i) => `<a${i}/>`))).toBe('too_large');
    expect(
      reason(
        '',
        times(5_001, (i) => ` xmlns:a${i}="x"`),
      ),
    ).toBe('too_large');
    expect(reason('<p:a/>', ` xmlns:p="${'x'.repeat(1_025)}"`)).toBe(
      'too_large',
    );
    // Around one tag: the tags it is in, and their attributes.
    expect(reason('<a>'.repeat(100) + '</a>'.repeat(100))).toBe('too_large');
    const attributes = times(50, (i) => ` a${i}=""`);
    expect(reason(`<a${attributes}/>`, attributes)).toBe('too_large');
    // Longer once written: a namespace at each use, a quote as `&quot;`.
    const uses = '<p:a/>'.repeat(1_900);
    expect(reason(uses, ` xmlns:p="${'x'.repeat(300)}"`)).toBe('too_large');
    expect(reason(uses, ` xmlns:p='${'"'.repeat(50)}'`)).toBe('too_large');
    expect(reason('>'.repeat(100_000))).toBe('too_large');
    // xml-crypto runs a Transform of any namespace, which node-saml doesn't count.
    const three = (tag: string) => `<${tag} xmlns="urn:other"/>`.repeat(3);
    expect(reason(`<Transforms>${three('Transform')}</Transforms>`)).toBe(
      'too_large',
    );
    expect(
      reason(`<Transform>${three('InclusiveNamespaces')}</Transform>`),
    ).toBe('too_large');
    expect(reason('<!a>')).toBe('not_xml');
    expect(reason('<a>')).toBe('not_xml');
    expect(reason('<a b/>')).toBe('not_xml');
    expect(checkXmlSize('<!DOCTYPE r [ ]><r/>')).toBe('doctype_not_allowed');
    expect(reason('<a xmlns="http://www.w3.org/1999/xhtm&#108;"/>')).toBe(
      'html_not_allowed',
    );
  });

  it('takes an answer of 950 groups, and one that starts with a byte order mark', () => {
    const value = `<saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">CN=${'A long group name '.repeat(8)}</saml:AttributeValue>\n`;
    expect(
      checkXmlSize(
        `\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${value.repeat(950)}</saml:Assertion>\n`,
      ),
    ).toBeUndefined();
    // Deeper than any provider's, with as many attributes.
    expect(
      checkXmlSize('<a b="" c="" d="">'.repeat(20) + '</a>'.repeat(20)),
    ).toBeUndefined();
  });
});
