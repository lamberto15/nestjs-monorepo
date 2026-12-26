# Translations

The API's texts in each language, built on `@nestjs/i18n`. Each module keeps its own catalog, so no central file lists them.

## What it does

- **Catalogs:** every `<module>/i18n/<locale>.json` is found and merged.
- **Locale of a request:** `?lang=`, then `X-Lang`, then the signed-in user's saved language, then `Accept-Language`, then the first of `LOCALES`.
- **Unsupported language:** the request is answered in the default language.
- **Response header:** responses carry `Content-Language`.
- **Validation errors:** this module's `validation` catalog words them.
- **Missing key:** it throws in development and tests, and falls back in production.
- **For clients:** `GET /v1/features` reports the enabled `locales`.

## Use it

Add your texts to your module's `i18n/en.json`. The top-level keys are namespaces:

```json
{ "invoices": { "title": "Invoices" } }
```

Translate with `t()`. Never hard-code a text.

```ts
import { t } from '@nestjs/i18n';

const title = t('invoices.title');
```

Outside a request (jobs, mail), pass the recipient's locale:

```ts
import { I18nService } from '@nestjs/i18n';

this.i18n.translate('invoices.title', { locale });
```

**Adding a language:** add a `<locale>.json` to every module's `i18n` folder, then name it in `LOCALES`.

## Settings

| Variable | Default | Does |
| --- | --- | --- |
| `LOCALES` | `en` when empty | Comma-separated languages to enable. The first is the default. |

## Limits

- Only English ships.
- Two catalogs may not define the same key. The start fails if they do.
