# Money

Money amounts that never go through a floating-point number, and the European Central Bank's exchange rates. Features import the library; the module adds the rates.

## What it does

- **`Money`** is an integer of minor units (cents, fils, yen) and its ISO 4217 code. It is immutable.
- **Two currencies never mix** (`CurrencyMismatchError`). Convert first.
- **Rounding happens once**, by a named mode: `half-up` (default), `half-even`, `half-down`, `up`, `down`, `ceiling`, `floor`.
- **In the API, amounts are decimal strings:** `{ "amount": "12.34", "currency": "EUR" }`.
- **Exchange rates are fetched** from the ECB every working day and used to convert through the euro.

## Use it

A record field (the generator's way):

```ts
total: field.money(),
```

A table of your own:

```ts
import { moneyColumns, moneyOf, moneyValues } from '../../modules/money/money.columns.js';
import { Money } from '../../modules/money/money.js';

export const invoices = tenantTable('invoices', {
  id: uuidPk(),
  ...moneyColumns('total'), // total_minor bigint, total_currency char(3)
});

const total = Money.of('12.34', 'EUR').times('1.19');
// write: moneyValues('total', total)   read: moneyOf(row, 'total')
```

Converting, with `imports: [MoneyModule]` and `ExchangeRatesService`:

```ts
const conversion = await this.rates.convert(total, 'USD', { rounding: 'half-up' });
// keep conversionValues('total', conversion) next to conversionColumns('total')
```

The library also has:

- **`Money`:** `of` (exact; too many decimals is `AmountPrecisionError`), `ofMinor`, `fromDecimal` (rounds), `sum`, `plus`, `minus`, `times`, `dividedBy`, `compare`, `toDecimal`, `toJSON`.
- **`allocate` and `split`:** parts always add up (largest remainder).
- **Decimals** (`decimal.ts`): exact arithmetic on strings.
- **`formatMoney(money, locale)`** through `Intl.NumberFormat`, with the currency's decimals and Latin digits unless you ask otherwise.
- **Schemas** (`money.schemas.ts`): `moneySchema`, `moneyResponseSchema`, `decimalSchema`, `currencyCodeSchema`, `roundingSchema`.
- **Unit prices and rates** have more decimals than a currency: store them as `numeric` columns, read as strings.

## Routes

Any signed-in user or API client may call them.

| Route | Who | Does |
| --- | --- | --- |
| `GET /v1/money/rates` | anyone signed in | rates of the newest working day on or before `date` (default today, UTC); 404 `rates_unavailable`; has an `ETag` |
| `GET /v1/money/convert` | anyone signed in | convert `amount`, `currency`, `to`, with optional `date` and `rounding` |

`convert` answers with the rate, its day and its source. It refuses with 400 (unknown currency, malformed amount, too many decimals) and 422 `rate_unavailable`.

Money errors in your own routes become problem details once a file imports `money.errors.ts`: 422 `currency_mismatch`; 400 `unknown_currency`, `amount_precision`, `invalid_decimal`. `MoneyModule` imports it.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `EXCHANGE_RATES_FETCH` | `on` | Fetch the ECB's rates. Use `off` for an app without money. |
| `EXCHANGE_RATES_ECB_URL` | `https://www.ecb.europa.eu/stats/eurofxref` | Where the ECB documents are (a mirror, or a test stub). |

## Limits

- Only currencies the ECB publishes convert, against the euro.
- An amount has at most its currency's decimals: `12.345 EUR` in a body is a 400. Its minor units must fit a 64-bit integer.
- Exponents follow ISO 4217 (0, 2, 3 or 4), not display conventions.
- Rates are global, not per tenant.
- With the fetch off, no new rates are stored.
- A failed fetch is logged and retried the next hour; the stored rates stay. Watch the metric `exchange_rates_age_seconds`.

## How it works

The job runs hourly at :07 UTC on one instance, as `system:exchange-rates`. It reads the ECB's daily document, or the 90-day history when the table is empty, far behind or missing a working day. A fetched document is stored whole in one transaction.

## Remove it

`pnpm module:remove money` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/computed-fields, documents, expressions and fields first. Records need fields, so most apps keep money and set `EXCHANGE_RATES_FETCH=off`.
