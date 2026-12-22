import { UnsupportedMediaTypeException } from '@nestjs/common';
import { detectContentType, type UploadFileInfo } from '@nestjs/storage';
import { textEncoding } from '../storage/storage.text.js';

/**
 * Recognizing an attachment by its bytes. @nestjs/storage knows images and
 * PDF by their signature; this adds what it leaves to the app: Office
 * documents and zip (a zip whose first entries are `word/`, `xl/` or
 * `ppt/` is a .docx, .xlsx or .pptx), audio (WAV, MP3, Ogg, FLAC), and
 * text, its encoding in the type's charset.
 */

/** How much of the start of a file `detectAttachmentType` reads. */
export const ATTACHMENT_SAMPLE_BYTES = 64 * 1024;

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const OFFICE: [marker: string, type: string][] = [
  [
    'word/',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  [
    'ppt/',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ],
];

/** `detectContentType` of `uploadToDisk()`: a type, or undefined (refused, 415). */
export function detectAttachmentType(
  bytes: Buffer,
  file: Pick<UploadFileInfo, 'mimetype'>,
): string | undefined {
  if (bytes.length === 0) {
    return undefined;
  }
  if (bytes.subarray(0, 4).equals(ZIP)) {
    const names = zipEntryNames(bytes);
    const office = OFFICE.find(([marker]) =>
      names.some((name) => name.startsWith(marker)),
    );
    return office?.[1] ?? 'application/zip';
  }
  const audio = detectAudioType(bytes);
  if (audio) {
    return audio;
  }
  // shortcut: text whose first accented letter comes after the sample is taken for UTF-8, read the whole file when such files come.
  const charset = textEncoding(bytes, bytes.length >= ATTACHMENT_SAMPLE_BYTES);
  if (!charset) {
    return undefined;
  }
  // Text is served as text, whatever it holds (HTML too): CSV when the client says so.
  const type =
    essence(file.mimetype) === 'text/csv' ? 'text/csv' : 'text/plain';
  return `${type}; charset=${charset}`;
}

/**
 * The names of the entries whose local headers are in the sample
 * (`PK\x03\x04`, the name's length at +26, the name at +30): what the
 * archive holds, not what its compressed bytes happen to contain.
 */
function zipEntryNames(bytes: Buffer) {
  const names: string[] = [];
  let at = 0;
  while ((at = bytes.indexOf(ZIP, at)) !== -1 && at + 30 <= bytes.length) {
    const nameLength = bytes.readUInt16LE(at + 26);
    const extraLength = bytes.readUInt16LE(at + 28);
    const name = bytes.toString('latin1', at + 30, at + 30 + nameLength);
    if (name) names.push(name);
    at += 30 + nameLength + extraLength;
  }
  return names;
}

/** Recognizes WAV, FLAC, Ogg, and MP3 audio from their leading bytes. */
function detectAudioType(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'fLaC') {
    return 'audio/flac';
  }
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === 'OggS') {
    return 'audio/ogg';
  }
  if (isMp3Bytes(bytes)) {
    return 'audio/mpeg';
  }
  return undefined;
}

/**
 * True for an ID3v2-tagged MP3 or a raw MPEG audio frame header (valid
 * version, layer, bitrate, sample rate). The tag's version (2 to 4), unused
 * flag bits and syncsafe size are checked too: text starting `ID3` (a CSV
 * column) is not a tag.
 */
function isMp3Bytes(bytes: Buffer): boolean {
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3]! >= 2 &&
    bytes[3]! <= 4 &&
    bytes[4] !== 0xff &&
    (bytes[5]! & 0x0f) === 0 &&
    (bytes[6]! & 0x80) === 0 &&
    (bytes[7]! & 0x80) === 0 &&
    (bytes[8]! & 0x80) === 0 &&
    (bytes[9]! & 0x80) === 0
  ) {
    return true;
  }
  return isMpegFrameSync(bytes, 0);
}

/** Validates an MPEG audio frame sync header at `offset` (prevents false positives on random binary). */
export function isMpegFrameSync(bytes: Buffer, offset: number): boolean {
  if (offset + 4 > bytes.length) return false;
  const b0 = bytes[offset]!;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03; // 1 = reserved
  const layer = (b1 >> 1) & 0x03; // 0 = reserved
  const bitrate = (b2 >> 4) & 0x0f; // 0 = free, 15 = bad
  const sampleRate = (b2 >> 2) & 0x03; // 3 = reserved
  return (
    version !== 1 &&
    layer !== 0 &&
    bitrate !== 0 &&
    bitrate !== 15 &&
    sampleRate !== 3
  );
}

/** Types a client may declare for a file of the detected family. */
const SAME = [
  [
    'application/zip',
    'application/x-zip-compressed',
    ...OFFICE.map(([, type]) => type),
  ],
  ['image/jpeg', 'image/jpg', 'image/pjpeg'],
  ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  ['audio/mpeg', 'audio/mp3', 'audio/x-mpeg'],
  ['audio/ogg', 'application/ogg'],
  ['audio/flac', 'audio/x-flac'],
];

/**
 * Refuses (415) a file whose bytes say something else than the type the
 * client declared: a `.png` that is text, a `.pdf` that is a zip. A client
 * that declares nothing (`application/octet-stream`) isn't contradicted.
 */
export function assertDeclaredType(declared: string, detected: string) {
  const claimed = essence(declared);
  const actual = essence(detected);
  if (
    claimed === '' ||
    claimed === 'application/octet-stream' ||
    claimed === actual ||
    (actual.startsWith('text/') && claimed.startsWith('text/')) ||
    SAME.some((family) => family.includes(claimed) && family.includes(actual))
  ) {
    return;
  }
  throw new UnsupportedMediaTypeException(
    `The file is ${actual}, not ${claimed} as declared.`,
  );
}

/** A content type without its parameters: `text/plain; charset=utf-8` → `text/plain`. */
export const essence = (type: string | undefined) =>
  (type ?? '').split(';')[0]!.trim().toLowerCase();

/** Whether `type`, parameters aside, is one of `allowed` (ATTACHMENT_ALLOWED_TYPES). */
export const isAllowedType = (type: string, allowed: readonly string[]) =>
  allowed.some((candidate) => essence(candidate) === essence(type));

/** The leading bytes `detectContentType()` of @nestjs/storage needs to recognize every signature it knows. */
const SIGNATURE_BYTES = 16;

/**
 * The type of a file's first `ATTACHMENT_SAMPLE_BYTES`, the way the upload
 * through the API decides it (`uploadToDisk()`): the storage package's
 * signatures first (images, PDF), then `detectAttachmentType`. For a file
 * that was not streamed through the API (a direct or resumable upload, read
 * back from the disk).
 */
export function detectUploadedType(
  sample: Buffer,
  declared: string,
): string | undefined {
  return (
    detectContentType(sample.subarray(0, SIGNATURE_BYTES)) ??
    detectAttachmentType(sample, { mimetype: declared })
  );
}

/** Other names of the types a browser may declare for a file. */
const ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'application/x-zip-compressed': 'application/zip',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'application/ogg': 'audio/ogg',
  'audio/x-flac': 'audio/flac',
};

/**
 * The `Content-Type` an announced upload is for, from the type the client
 * declares: one of ours, not the client's spelling. Text is `text/plain`
 * (`text/csv` for CSV) in UTF-8. Undefined when the client declares nothing
 * (or `application/octet-stream`): an announced upload names its type, since
 * a signed URL is bound to it.
 *
 * shortcut: text that turns out to be Windows-1252 keeps `charset=utf-8` on
 * its stored object (the attachment's own type is right), store it again
 * with the detected type once a client reads the charset of a download.
 */
export function directUploadType(declared: string): string | undefined {
  const type = essence(declared);
  if (type === '' || type === 'application/octet-stream') return undefined;
  if (type === 'text/csv') return 'text/csv; charset=utf-8';
  if (type.startsWith('text/')) return 'text/plain; charset=utf-8';
  return ALIASES[type] ?? type;
}

/** Whether two content types are the same, parameters aside. */
export const sameType = (a: string, b: string) => essence(a) === essence(b);
