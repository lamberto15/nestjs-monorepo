import {
  failureText,
  hintsOf,
  openSealed,
  sealedText,
} from './sealed-fields.js';

describe('sealed fields', () => {
  it('open for their own row only', () => {
    const text = sealedText('row-1', { apiKey: 'a-secret' });
    expect(openSealed('row-1', text)).toEqual({ apiKey: 'a-secret' });
    expect(() => openSealed('row-2', text)).toThrow('another row');
  });

  it('give a hint of a long secret, none of a short one', () => {
    expect(
      hintsOf({ apiKey: 'key-0123456789-abcd', password: 'hunter2hunter2' }),
    ).toEqual({});
    expect(hintsOf({ apiKey: 'key-0123456789-0123-abcd' })).toEqual({
      apiKey: 'abcd',
    });
  });
});

describe('failureText', () => {
  it('keeps what the provider said, without the secrets or who was written to', () => {
    const text = failureText(
      new Error(
        'Refused key-123 for <ann@example.com>\r\nand +4915112345678 (550 5.7.1)',
      ),
      { apiKey: 'key-123' },
    );
    expect(text).toContain('550 5.7.1');
    for (const hidden of ['key-123', 'ann', '4915112345678', '\n', '\r']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('cuts a server that answers pages', () => {
    expect(failureText('a@'.repeat(100_000), {}).length).toBeLessThanOrEqual(
      300,
    );
  });
});
