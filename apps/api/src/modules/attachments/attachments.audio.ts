import { buffer } from 'node:stream/consumers';
import { UnprocessableEntityException } from '@nestjs/common';
import type { StorageDisk } from '@nestjs/storage';
import {
  ATTACHMENT_SAMPLE_BYTES,
  essence,
  isMpegFrameSync,
} from './attachments.types.js';

/**
 * Hard ceiling (7 days in seconds) on audio duration parsed from file headers.
 * Prevents a crafted WAV/FLAC/Ogg/MP3 header from overflowing a 32-bit integer
 * column (500) even when no stricter `ATTACHMENT_MAX_AUDIO_SECONDS` is set.
 */
export const MAX_AUDIO_DURATION_SECONDS = 7 * 86_400;

const AUDIO_TYPES = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/ogg',
  'audio/flac',
]);

export const isAudioType = (contentType: string) =>
  AUDIO_TYPES.has(essence(contentType));

export type AudioDurationResult =
  | { status: 'ok'; seconds: number }
  | { status: 'overflow'; seconds: number }
  | { status: 'unreadable' };

/**
 * Parses audio duration in seconds from WAV, FLAC, Ogg (Vorbis/Opus), or MP3
 * headers with zero external dependencies, guarding against crafted headers
 * that declare impossible or integer-overflowing durations.
 */
export function readAudioDuration(
  head: Buffer,
  contentType: string,
  totalBytes: number,
  /** Ogg: the file's last bytes. MP3: the bytes from where an ID3 tag longer than the head ends. */
  more?: Buffer,
): AudioDurationResult {
  const type = essence(contentType);
  let seconds: number | undefined;
  switch (type) {
    case 'audio/wav':
      seconds = wavDuration(head, totalBytes);
      break;
    case 'audio/flac':
      seconds = flacDuration(head);
      break;
    case 'audio/ogg':
      seconds = oggDuration(head, more ?? head);
      break;
    case 'audio/mpeg':
      seconds = mp3Duration(head, totalBytes, more);
      break;
    default:
      return { status: 'unreadable' };
  }
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return { status: 'unreadable' };
  }
  if (seconds > MAX_AUDIO_DURATION_SECONDS) {
    return { status: 'overflow', seconds };
  }
  return { status: 'ok', seconds };
}

/**
 * Reads the stored audio file's header (and the tail for Ogg, the first
 * frame past a long ID3 tag for MP3) and enforces both the anti-overflow
 * ceiling (`MAX_AUDIO_DURATION_SECONDS`) and any configured `maxSeconds`
 * limit (`ATTACHMENT_MAX_AUDIO_SECONDS`). Returns the duration in whole
 * seconds, rounded up; undefined for a file that isn't audio, or whose
 * duration can't be read when no limit is set.
 */
export async function assertAudioDuration(
  disk: StorageDisk,
  key: string,
  contentType: string,
  size: number,
  maxSeconds: number,
): Promise<number | undefined> {
  if (!isAudioType(contentType)) return undefined;
  const head = await readRange(
    disk,
    key,
    0,
    Math.min(size, ATTACHMENT_SAMPLE_BYTES),
  );
  let more: Buffer | undefined;
  const tagEnd = id3TagEnd(head);
  if (essence(contentType) === 'audio/ogg' && size > ATTACHMENT_SAMPLE_BYTES) {
    const start = Math.max(0, size - ATTACHMENT_SAMPLE_BYTES);
    more = await readRange(disk, key, start, size - start);
  } else if (
    essence(contentType) === 'audio/mpeg' &&
    tagEnd > 0 &&
    tagEnd + MPEG_PROBE_BYTES > head.length &&
    tagEnd < size
  ) {
    // An ID3 tag with cover art outgrows the head: the first frame is past it.
    more = await readRange(
      disk,
      key,
      tagEnd,
      Math.min(MPEG_PROBE_BYTES, size - tagEnd),
    );
  }
  const result = readAudioDuration(head, contentType, size, more);
  if (result.status === 'overflow') {
    throw new UnprocessableEntityException({
      code: 'attachment_audio_too_long',
      message: `Audio duration exceeds the maximum allowed (${maxSeconds || MAX_AUDIO_DURATION_SECONDS} seconds).`,
    });
  }
  if (result.status === 'unreadable') {
    if (maxSeconds > 0) {
      throw new UnprocessableEntityException({
        code: 'attachment_audio_unreadable',
        message: 'Audio header does not declare a readable duration.',
      });
    }
    return undefined;
  }
  if (maxSeconds > 0 && result.seconds > maxSeconds) {
    throw new UnprocessableEntityException({
      code: 'attachment_audio_too_long',
      message: `Audio duration exceeds the maximum allowed (${maxSeconds} seconds).`,
    });
  }
  return Math.ceil(result.seconds);
}

async function readRange(
  disk: StorageDisk,
  key: string,
  start: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const { body } = await disk.get(key, {
    range: { start, end: start + length - 1 },
  });
  return buffer(body);
}

/**
 * The data chunk's declared size is believed only up to the bytes the file
 * has: a streaming recorder writes 0xFFFFFFFF, and a crafted header may
 * claim hours in a few bytes.
 */
function wavDuration(bytes: Buffer, totalBytes: number): number | undefined {
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return undefined;
  }
  let byteRate: number | undefined;
  let dataSize: number | undefined;
  let dataStart = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 12 <= bytes.length) {
      byteRate = bytes.readUInt32LE(body + 8);
    } else if (id === 'data') {
      dataSize = size;
      dataStart = body;
      break;
    }
    const next = body + size + (size % 2);
    if (next <= offset) break;
    offset = next;
  }
  if (!byteRate || byteRate <= 0 || dataSize === undefined) {
    return undefined;
  }
  return Math.min(dataSize, Math.max(0, totalBytes - dataStart)) / byteRate;
}

function flacDuration(bytes: Buffer): number | undefined {
  if (bytes.length < 42 || bytes.toString('ascii', 0, 4) !== 'fLaC') {
    return undefined;
  }
  const blockType = bytes[4]! & 0x7f;
  const blockLength = (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!;
  if (blockType !== 0 || blockLength < 34) {
    return undefined;
  }
  // STREAMINFO bytes 10..17 (relative to block start at offset 8):
  // 20-bit sample rate, 3-bit channels-1, 5-bit bps-1, 36-bit total samples.
  const b18 = bytes[18]!;
  const b19 = bytes[19]!;
  const b20 = bytes[20]!;
  const b21 = bytes[21]!;
  const sampleRate = (b18 << 12) | (b19 << 4) | (b20 >> 4);
  if (sampleRate <= 0) return undefined;
  const high = BigInt(b21 & 0x0f);
  const low = BigInt(bytes.readUInt32BE(22));
  const totalSamples = (high << 32n) | low;
  if (totalSamples === 0n) return undefined;
  return Number(totalSamples) / sampleRate;
}

function oggDuration(head: Buffer, tail: Buffer): number | undefined {
  if (head.length < 28 || head.toString('ascii', 0, 4) !== 'OggS') {
    return undefined;
  }
  const segments = head[26]!;
  const payloadStart = 27 + segments;
  if (payloadStart >= head.length) return undefined;

  let sampleRate: number | undefined;
  if (
    payloadStart + 8 <= head.length &&
    head.toString('ascii', payloadStart, payloadStart + 8) === 'OpusHead'
  ) {
    sampleRate = 48_000;
  } else if (
    payloadStart + 16 <= head.length &&
    head[payloadStart] === 0x01 &&
    head.toString('ascii', payloadStart + 1, payloadStart + 7) === 'vorbis'
  ) {
    sampleRate = head.readUInt32LE(payloadStart + 12);
  }
  if (!sampleRate || sampleRate <= 0) return undefined;

  // Scan backwards for the last OggS page with a valid granule position.
  for (let at = tail.length - 14; at >= 0; at--) {
    if (
      tail[at] === 0x4f &&
      tail[at + 1] === 0x67 &&
      tail[at + 2] === 0x67 &&
      tail[at + 3] === 0x53 &&
      tail[at + 4] === 0
    ) {
      const granule = tail.readBigInt64LE(at + 6);
      if (granule >= 0n) {
        return Number(granule) / sampleRate;
      }
    }
  }
  return undefined;
}

const MPEG1_L3_BITRATES = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MPEG2_L3_BITRATES = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];
const MPEG1_L2_BITRATES = [
  0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0,
];
const MPEG1_L1_BITRATES = [
  0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0,
];
const MPEG2_L1_BITRATES = [
  0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0,
];
const SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44_100, 48_000, 32_000], // MPEG 1
  2: [22_050, 24_000, 16_000], // MPEG 2
  0: [11_025, 12_000, 8_000], // MPEG 2.5
};

/** How much is read past an ID3 tag the head doesn't hold, to find the first frame (and its Xing header). */
const MPEG_PROBE_BYTES = 4096;

/** Where an ID3v2 tag at the start of the file ends (10 header bytes and its syncsafe size), 0 without one. */
function id3TagEnd(bytes: Buffer): number {
  if (
    bytes.length < 10 ||
    bytes[0] !== 0x49 ||
    bytes[1] !== 0x44 ||
    bytes[2] !== 0x33
  ) {
    return 0;
  }
  return (
    10 +
    (((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f))
  );
}

/**
 * `afterTag`: the bytes from the end of an ID3 tag the head doesn't hold
 * whole, so frame offsets in it start at the tag's end.
 */
function mp3Duration(
  head: Buffer,
  totalBytes: number,
  afterTag?: Buffer,
): number | undefined {
  const tagEnd = id3TagEnd(head);
  const bytes = afterTag ?? head;
  const base = afterTag ? tagEnd : 0;
  let offset = afterTag ? 0 : tagEnd;
  while (offset + 4 <= bytes.length && !isMpegFrameSync(bytes, offset)) {
    offset++;
  }
  if (!isMpegFrameSync(bytes, offset)) return undefined;

  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  const b3 = bytes[offset + 3]!;
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03; // 3=L1, 2=L2, 1=L3
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleRateIdx = (b2 >> 2) & 0x03;
  const channelMode = (b3 >> 6) & 0x03;
  const sampleRate = SAMPLE_RATES[version]?.[sampleRateIdx];
  if (!sampleRate) return undefined;

  const isMpeg1 = version === 3;
  const samplesPerFrame =
    layer === 3 ? 384 : layer === 2 || isMpeg1 ? 1152 : 576;

  // Check Xing / Info VBR header for exact frame count.
  const sideInfoSize = isMpeg1
    ? channelMode === 3
      ? 17
      : 32
    : channelMode === 3
      ? 9
      : 17;
  const xingAt = offset + 4 + sideInfoSize;
  if (xingAt + 12 <= bytes.length) {
    const tag = bytes.toString('ascii', xingAt, xingAt + 4);
    if (tag === 'Xing' || tag === 'Info') {
      const flags = bytes.readUInt32BE(xingAt + 4);
      if ((flags & 0x01) !== 0) {
        const frames = bytes.readUInt32BE(xingAt + 8);
        return (frames * samplesPerFrame) / sampleRate;
      }
    }
  }

  // Fallback to CBR calculation using the first frame's bitrate.
  const table =
    layer === 3
      ? isMpeg1
        ? MPEG1_L1_BITRATES
        : MPEG2_L1_BITRATES
      : layer === 2
        ? isMpeg1
          ? MPEG1_L2_BITRATES
          : MPEG2_L3_BITRATES
        : isMpeg1
          ? MPEG1_L3_BITRATES
          : MPEG2_L3_BITRATES;
  const kbps = table[bitrateIdx];
  if (!kbps) return undefined;
  const audioBytes = Math.max(0, totalBytes - base - offset);
  return (audioBytes * 8) / (kbps * 1000);
}
