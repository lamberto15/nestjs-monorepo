import { oneLine } from '../../core/mail/mail.queue.js';
import { logRedaction, REDACTED } from '../../core/logging/redaction.js';

type Fields = Record<string, string>;

/**
 * What is encrypted: the secret fields with the row's id. The encryption
 * binds a value to its table, column and tenant; the id binds it to its row,
 * so one copied onto another credential of the tenant does not open there.
 */
export const sealedText = (id: string, secrets: Fields) =>
  JSON.stringify({ id, secrets });

/** The secret fields of what `sealedText()` made for this row. */
export function openSealed(id: string, text: string): Fields {
  const sealed = JSON.parse(text) as { id: string; secrets: Fields };
  if (sealed.id !== id) {
    throw new Error("The credential's secrets belong to another row.");
  }
  return sealed.secrets;
}

/** Shorter secrets (a mail server's password) get no hint: four characters would be too much of them. */
const HINT_FROM = 20;

/** The last four characters of each long secret, by field. */
export const hintsOf = (secrets: Fields): Fields =>
  Object.fromEntries(
    Object.entries(secrets)
      .filter(([, value]) => value.length >= HINT_FROM)
      .map(([field, value]) => [field, value.slice(-4)]),
  );

/**
 * What a provider said when it failed, fit to be kept and shown: none of the
 * credential's secrets, no address or number of who was written to, one line.
 */
export function failureText(error: unknown, secrets: Fields): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const value of Object.values(secrets)) {
    text = text.replaceAll(value, REDACTED);
  }
  // Cut before the patterns: a mail server may answer pages.
  return oneLine(logRedaction.redactText(text.slice(0, 1000)))
    .replace(/[^\s<>@]+@[^\s<>@]+/g, '[address]')
    .replace(/\+?\d{7,15}/g, '[number]')
    .slice(0, 300);
}
