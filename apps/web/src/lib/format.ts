import i18n from 'i18next';

/**
 * A list's total as text: "1,000+" where the API stopped counting
 * (`totalCapped`), so nobody takes it for all there is.
 */
export const formatTotal = (total: number, capped = false) =>
  `${new Intl.NumberFormat(i18n.language || 'en-US').format(total)}${capped ? '+' : ''}`;

export function formatDate(
  date: Date | string | number | undefined,
  opts: Intl.DateTimeFormatOptions = {},
) {
  if (!date) return '';

  try {
    // Patched in: the UI language, not a fixed en-US.
    return new Intl.DateTimeFormat(i18n.language || 'en-US', {
      month: opts.month ?? 'long',
      day: opts.day ?? 'numeric',
      year: opts.year ?? 'numeric',
      ...opts,
    }).format(new Date(date));
  } catch {
    return '';
  }
}
