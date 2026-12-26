# FAQ

## Using it

### Is it free for commercial use?

Yes. The licence is [MIT](../LICENSE). Your project may take any licence, and keeps the template's notice with its code.

### Is it a framework or a boilerplate?

A template. You get a copy of the code, and it is yours. No package of ours runs your app. `create-nestjs-monorepo` only makes the copy.

### Can I take later releases?

Yes, by merging them, for as long as you want. No release promises compatibility with what you changed. The less you edit the template's own files, the easier it is ([upgrading](upgrading.md)).

### Do I have to keep every module?

No. `pnpm module:list` shows what can go, and `pnpm module:remove` takes a module out with its pages and settings ([removing a module](removing-a-module.md)). `core` stays.

### Does it send my data anywhere?

Nothing about you or your project is sent to us. The app calls the outside services you configure, and two that are on by default:

- **Breached passwords.** New passwords, and now and then the one used to sign in, are checked against Have I Been Pwned. Only the first five characters of its hash leave the server. `PASSWORD_BREACH_CHECK=off` stops it.
- **Exchange rates.** They are fetched from the European Central Bank every working day. `EXCHANGE_RATES_FETCH=off` stops it.

## What it can do

### Do I need more than one tenant?

No. `TENANCY=single` runs one, and you may switch later without moving data ([tenancy](tenancy.md)).

### Can I use MySQL, MongoDB or SQLite?

No. Tenants are kept apart by PostgreSQL's row-level security.

### Can I use it without the web app?

Yes. The API serves the web app only when `WEB_ROOT` is set, and any client can use the API. The image sets it.

### Can I build a mobile app on it?

Yes. Native apps sign in for tokens instead of a cookie, with passkeys, magic links and providers too ([iam/account](../apps/api/src/iam/account/README.md)). The template ships no mobile app.

### Can I add another language?

Yes. Texts are in catalogs: `<module>/i18n/` in the API, `src/locales/` in the web app. English is the only one that ships ([core/i18n](../apps/api/src/core/i18n/README.md)).

### Can I show my customers their own brand?

Yes: a logo, colours, mail and a domain for each tenant ([branding](../apps/api/src/modules/branding/README.md)).

## Working on it

### Where does my code go?

Business records in `apps/api/src/features`, a capability of your own in a new `apps/api/src/modules/<name>` ([architecture](architecture.md)).

### Why is there no sample feature?

So there is nothing to delete. [Your first feature](first-feature.md) makes one with a command, and `apps/api/test/fixtures/test-items` is written by hand.

### Can a coding agent work on it?

Yes, with no setup ([AI-assisted development](ai-assisted-development.md)).

### How many users can it take?

One server with 2 cores and 4 GB answered about 480 people working at the same moment. How it was measured, and what to add for more: [sizing](sizing.md).

### Why this library and not that one?

[Why it is built this way](decisions.md).
