/**
 * The encoding of a text file, told from its first bytes: UTF-8, else
 * Windows-1252 (what Excel's plain "CSV" and older Windows programs write).
 * Undefined when they are not text: a control character other than a tab or a
 * line break, or one of the five bytes Windows-1252 has no character for.
 * `cut`: there is more of the file, so they may end inside a character.
 */
export function textEncoding(
  bytes: Buffer,
  cut: boolean,
): 'utf-8' | 'windows-1252' | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
      stream: cut,
    });
    // oxlint-disable-next-line no-control-regex
    return /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) ? undefined : 'utf-8';
  } catch {
    // oxlint-disable-next-line no-control-regex
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x81\x8d\x8f\x90\x9d]/.test(
      bytes.toString('latin1'),
    )
      ? undefined
      : 'windows-1252';
  }
}
