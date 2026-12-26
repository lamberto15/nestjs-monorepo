# Expressions

A small, safe expression language for computed fields and for rules declared in code or written by a tenant, such as an automation's condition.

## What it does

- **Safe:** a hand-written parser, with no `eval`, `Function`, `vm` or SQL. Only the operators, functions and names it was compiled with exist.
- **Typed:** compiled once against names and types (`int`, `decimal`, `money`, `string`, `bool`, `date`, `datetime`). Mistakes fail the compile.
- **Exact:** numbers are decimals, so `0.1 + 0.2` is `0.3`. A division keeps 10 decimals (half-up), a product at most 20. Money never mixes currencies.
- **Deterministic:** no clock, randomness, locale or I/O. No loops.
- **Null:** an empty input makes arithmetic, ordering (`<`, `<=`, `>`, `>=`) and most functions null. `==` and `!=` always answer true or false: an empty value equals only `null`, so `x != 'a'` is true when `x` is empty. Test with `coalesce()` or `== null`. `and`, `or`, `not` and `if()` read null as false.

## Use it

```ts
import { compileExpression } from '../../modules/expressions/expression.js';

const rule = compileExpression("status == 'sent' and total > 100", {
  status: 'string',
  total: 'decimal',
});
rule.type; // 'bool'
rule.reads; // ['status', 'total']: check the caller may read each
rule.evaluate({ status: 'sent', total: '120.00' }); // true
```

`evaluate` takes values as the API shows them and answers in the API's form of the type. It has no module to import.

## The language

| Syntax | Meaning |
| --- | --- |
| `12`, `0.19`, `'text'`, `"text"`, `true`, `false`, `null` | literals |
| `quantity`, `createdAt` | a name the expression was compiled with |
| `+ - * /`, unary `-` | numbers; money ± money, money * or / a number, money / money (a ratio) |
| `== != < <= > >=` | one type (an int compares with a decimal); comparisons don't chain |
| `and`, `or`, `not` | bools |

Functions: `if(c, a, b)`, `coalesce(a, b, …)`, `round(x[, places])`, `floor`, `ceil`, `abs`, `min`, `max`, `length`, `lower`, `upper`, `trim`, `concat`, `text`, `daysBetween(a, b)`, `minutesBetween(a, b)`, `addDays(date, n)`, `date('2026-01-31')`, `datetime('…Z')`.

## Limits

- **Size** (`EXPRESSION_LIMITS`): 2000 characters, 200 parts, 24 levels, 30 whole digits, strings of 10,000 characters.
- **Compile errors** (`ExpressionError`, with `position` where known): `syntax`, `too_long`, `too_complex`, `too_deep`, `unknown_name`, `unknown_function`, `type`.
- **Evaluation errors:** `division_by_zero`, `currency_mismatch`, `out_of_range`, `invalid_value`.
- `round()` takes 0 to 10 places. `min` and `max` take 2 to 8 values, `concat` up to 16.

## Remove it

`pnpm module:remove expressions` is a dry run; `--apply` does it ([removing a module](../../../../../docs/removing-a-module.md)).
Remove modules/automations, computed-fields and data-quality first.
