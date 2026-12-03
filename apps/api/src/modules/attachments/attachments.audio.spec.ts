import {
  MAX_AUDIO_DURATION_SECONDS,
  readAudioDuration,
} from './attachments.audio.js';
import {
  assertDeclaredType,
  detectAttachmentType,
  directUploadType,
} from './attachments.types.js';

function makeWav(byteRate: number, dataSize: number) {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + Math.min(dataSize, 1000), 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sampleRate
  buf.writeUInt32LE(byteRate, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize >>> 0, 40);
  return buf;
}

function makeFlac(sampleRate: number, totalSamples: bigint) {
  const buf = Buffer.alloc(42);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last metadata block, type 0 = STREAMINFO
  buf[5] = 0;
  buf[6] = 0;
  buf[7] = 34;
  // bytes 18..25: 20-bit sampleRate, 3-bit channels-1, 5-bit bps-1, 36-bit totalSamples
  buf[18] = (sampleRate >> 12) & 0xff;
  buf[19] = (sampleRate >> 4) & 0xff;
  buf[20] = ((sampleRate & 0x0f) << 4) | 0x00;
  buf[21] = Number((totalSamples >> 32n) & 0x0fn);
  buf.writeUInt32BE(Number(totalSamples & 0xffffffffn), 22);
  return buf;
}

function makeOggOpus(granule: bigint) {
  // First page with OpusHead + second page with final granule.
  const page1 = Buffer.alloc(27 + 1 + 19);
  page1.write('OggS', 0, 'ascii');
  page1[26] = 1;
  page1[27] = 19;
  page1.write('OpusHead', 28, 'ascii');

  const page2 = Buffer.alloc(27 + 1 + 4);
  page2.write('OggS', 0, 'ascii');
  page2.writeBigInt64LE(granule, 6);
  page2[26] = 1;
  page2[27] = 4;

  return Buffer.concat([page1, page2]);
}

function makeMp3Cbr(totalBytes: number) {
  // MPEG 1, Layer 3, 128 kbps (index 9), 44100 Hz (index 0)
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]);
  return { head: frame, totalBytes };
}

describe('audio attachment detection and duration', () => {
  it('recognizes WAV, FLAC, Ogg and MP3 by their bytes and accepts common MIME aliases', () => {
    expect(
      detectAttachmentType(makeWav(16_000, 32_000), {
        mimetype: 'audio/x-wav',
      }),
    ).toBe('audio/wav');
    expect(
      detectAttachmentType(makeFlac(44_100, 44_100n), {
        mimetype: 'audio/x-flac',
      }),
    ).toBe('audio/flac');
    expect(
      detectAttachmentType(makeOggOpus(48_000n), {
        mimetype: 'application/ogg',
      }),
    ).toBe('audio/ogg');
    expect(
      detectAttachmentType(makeMp3Cbr(16_000).head, { mimetype: 'audio/mp3' }),
    ).toBe('audio/mpeg');

    expect(() => assertDeclaredType('audio/x-wav', 'audio/wav')).not.toThrow();
    expect(() => assertDeclaredType('audio/mp3', 'audio/mpeg')).not.toThrow();
    expect(() =>
      assertDeclaredType('application/ogg', 'audio/ogg'),
    ).not.toThrow();
    expect(() =>
      assertDeclaredType('audio/x-flac', 'audio/flac'),
    ).not.toThrow();
    expect(directUploadType('audio/x-wav')).toBe('audio/wav');
    expect(directUploadType('audio/mp3')).toBe('audio/mpeg');
  });

  it('reads exact durations from WAV, FLAC, Ogg and MP3 headers', () => {
    expect(
      readAudioDuration(makeWav(16_000, 160_000), 'audio/wav', 160_044),
    ).toEqual({
      status: 'ok',
      seconds: 10,
    });
    expect(
      readAudioDuration(makeFlac(48_000, 480_000n), 'audio/flac', 50_000),
    ).toEqual({
      status: 'ok',
      seconds: 10,
    });
    expect(
      readAudioDuration(makeOggOpus(480_000n), 'audio/ogg', 10_000),
    ).toEqual({
      status: 'ok',
      seconds: 10,
    });
    const mp3 = makeMp3Cbr(160_000); // 160 KB @ 128 kbps = 10 s
    expect(readAudioDuration(mp3.head, 'audio/mpeg', mp3.totalBytes)).toEqual({
      status: 'ok',
      seconds: 10,
    });
  });

  it('flags crafted headers whose declared duration overflows the ceiling instead of overflowing an integer column', () => {
    // byteRate = 1 byte/s, dataSize = 0xffffffff (~136 years!)
    const craftedWav = makeWav(1, 0xffffffff);
    const wavResult = readAudioDuration(craftedWav, 'audio/wav', 44);
    expect(wavResult.status).toBe('overflow');
    if (wavResult.status === 'overflow') {
      expect(wavResult.seconds).toBeGreaterThan(MAX_AUDIO_DURATION_SECONDS);
    }

    // FLAC with sampleRate = 1 Hz, totalSamples = 2^35 (~1089 years!)
    const craftedFlac = makeFlac(1, 1n << 35n);
    expect(readAudioDuration(craftedFlac, 'audio/flac', 42).status).toBe(
      'overflow',
    );
  });
});
