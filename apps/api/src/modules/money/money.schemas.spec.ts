import { moneySchema } from './money.schemas.js';

const issues = (amount: string, currency: string) =>
  moneySchema
    .safeParse({ amount, currency })
    .error?.issues.map((issue) => issue.message) ?? [];

describe('moneySchema', () => {
  it("takes at most the currency's decimals, trailing zeros not counted", () => {
    expect(issues('12.34', 'EUR')).toEqual([]);
    expect(issues('12.340', 'EUR')).toEqual([]);
    expect(issues('12.3400000', 'EUR')).toEqual([]);
    expect(issues('12', 'EUR')).toEqual([]);
    expect(issues('100.000', 'JPY')).toEqual([]);
    expect(issues('12.345', 'EUR')).toEqual([
      'has more decimals than EUR has (2)',
    ]);
    expect(issues('12.3450', 'EUR')).toEqual([
      'has more decimals than EUR has (2)',
    ]);
    expect(issues('100.5', 'JPY')).toEqual([
      'has more decimals than JPY has (0)',
    ]);
  });

  it('says what a text must be: an amount alone names no currency', () => {
    expect(
      moneySchema.safeParse('1250.00').error?.issues.map((i) => i.message),
    ).toEqual(['must be an amount and its currency (in a file: 12.50 EUR)']);
  });

  it('takes what its column holds, a bigint of minor units, and no more', () => {
    expect(issues('92233720368547758.07', 'EUR')).toEqual([]);
    expect(issues('-92233720368547758.08', 'EUR')).toEqual([]);
    expect(issues('92233720368547758.08', 'EUR')).toEqual(['is too large']);
    expect(issues('-92233720368547758.09', 'EUR')).toEqual(['is too large']);
    expect(issues('9223372036854775807', 'JPY')).toEqual([]);
    expect(issues('9223372036854775808', 'JPY')).toEqual(['is too large']);
  });

  it('refuses a long amount of zeros quickly', () => {
    const started = performance.now();
    expect(issues(`1.${'0'.repeat(50_000)}1`, 'EUR')).not.toEqual([]);
    expect(issues(`1.${'0'.repeat(50_000)}`, 'EUR')).not.toEqual([]);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
