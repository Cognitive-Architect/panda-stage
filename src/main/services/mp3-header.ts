/** Shared header checks for ordinary audio inspection and embedded FLA streams. */
export function readId3AudioOffset(initial: Buffer): number {
  if (initial.toString('ascii', 0, 3) !== 'ID3') return 0;
  if (initial.length < 10) throw new Error('Truncated ID3 header.');
  const size = initial.subarray(6, 10);
  if (size.some((value) => value > 0x7f)) throw new Error('Invalid ID3 synchsafe size.');
  return 10 + (size[0]! << 21) + (size[1]! << 14) + (size[2]! << 7) + size[3]!;
}

export function readMpegAudioHeader(bytes: Uint8Array, offset: number) {
  if (offset + 4 > bytes.length) return undefined;
  const second = bytes[offset + 1]!;
  const third = bytes[offset + 2]!;
  const version = (second >> 3) & 3;
  const layer = (second >> 1) & 3;
  const bitrateIndex = third >> 4;
  const rateIndex = (third >> 2) & 3;
  if (bytes[offset] !== 255 || (second & 224) !== 224 || version === 1 || layer === 0 ||
      bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return undefined;
  return { version, layer, bitrateIndex, rateIndex, padding: (third >> 1) & 1 };
}

const mpeg1Layer3Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Layer3Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

export interface Mp3ProbeInfo {
  readonly codecName: 'mp3';
  readonly sampleRate: number;
  readonly channels: number;
  readonly durationSeconds: number;
  readonly gaplessSamples?: number;
  readonly bitrateKbps: number;
  readonly frameCount: number;
  readonly isVbr: boolean;
}

function readLayer3Frame(bytes: Uint8Array, offset: number) {
  const header = readMpegAudioHeader(bytes, offset);
  if (!header || header.layer !== 1) return undefined;
  const mpeg1 = header.version === 3;
  const sampleRate = [44100, 48000, 32000][header.rateIndex]! / (mpeg1 ? 1 : header.version === 2 ? 2 : 4);
  const bitrate = (mpeg1 ? mpeg1Layer3Rates : mpeg2Layer3Rates)[header.bitrateIndex]!;
  const samplesPerFrame = mpeg1 ? 1152 : 576;
  const length = Math.floor((mpeg1 ? 144000 : 72000) * bitrate / sampleRate) + header.padding;
  const channelMode = (bytes[offset + 3]! >> 6) & 3;
  const channels = channelMode === 3 ? 1 : 2;
  return { mpeg1, sampleRate, bitrate, samplesPerFrame, channels, end: offset + length };
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  );
}

/**
 * In-process Layer III MP3 probe for fast duration/format inspection without spawning ffprobe.
 * Handles ID3v2/ID3v1 tags, MPEG-1/2/2.5 Layer III, Xing/Info/VBRI headers, and full frame walks.
 * Returns undefined on ambiguous, truncated, or non-Layer-III streams so callers can fall back to ffprobe.
 */
export function probeMp3Bytes(bytes: Uint8Array): Mp3ProbeInfo | undefined {
  if (bytes.byteLength < 4) return undefined;
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 10));
  let offset: number;
  try {
    offset = readId3AudioOffset(prefix);
  } catch {
    return undefined;
  }
  if (offset > 0) {
    const version = prefix[3]!;
    if (version < 2 || version > 4) return undefined;
    if (version === 4 && (prefix[5]! & 0x10)) {
      if (offset + 10 > bytes.byteLength) return undefined;
      if (Buffer.from(bytes.subarray(offset, offset + 3)).toString('ascii') !== '3DI') return undefined;
      offset += 10;
    }
  }
  if (offset >= bytes.byteLength) return undefined;

  const streamEnd =
    bytes.byteLength - offset >= 128 &&
    Buffer.from(bytes.subarray(bytes.byteLength - 128, bytes.byteLength - 125)).toString('ascii') === 'TAG'
      ? bytes.byteLength - 128
      : bytes.byteLength;

  // Locate first valid MPEG Layer III frame (allow small leading zero padding <= 64 bytes).
  let first = readLayer3Frame(bytes, offset);
  if (!first) {
    const scanLimit = Math.min(streamEnd - 4, offset + 64);
    for (let pos = offset + 1; pos <= scanLimit; pos += 1) {
      if (bytes[pos] === 0xff) {
        const candidate = readLayer3Frame(bytes, pos);
        if (candidate && candidate.end <= streamEnd) {
          offset = pos;
          first = candidate;
          break;
        }
      }
    }
  }
  if (!first || first.end > streamEnd) return undefined;

  // Check Xing / Info VBR header inside the first frame (accounting for optional 2-byte CRC when protection bit === 0).
  const crcBytes = (bytes[offset + 1]! & 1) === 0 ? 2 : 0;
  const xingSideInfo = first.mpeg1
    ? (first.channels === 1 ? 17 : 32)
    : (first.channels === 1 ? 9 : 17);
  const xingOffset = offset + 4 + crcBytes + xingSideInfo;
  let declaredFrames: number | undefined;
  let declaredVbr = false;
  let paddingSamples = 0;
  const vbriOffset = offset + 36 + crcBytes;
  const tagAt = (pos: number) => Buffer.from(bytes.subarray(pos, pos + 4)).toString('ascii');
  if (xingOffset + 12 <= first.end && ['Xing', 'Info'].includes(tagAt(xingOffset))) {
    const flags = readUint32BE(bytes, xingOffset + 4);
    if (flags & 1) declaredFrames = readUint32BE(bytes, xingOffset + 8);
    const lengthOffset = xingOffset + ((flags & 1) ? 12 : 8);
    if ((flags & 2) && (lengthOffset + 4 > first.end ||
        readUint32BE(bytes, lengthOffset) > streamEnd - offset)) return undefined;
    declaredVbr = tagAt(xingOffset) === 'Xing';
    // LAME-compatible tags store encoder delay and trailing padding as two 12-bit fields.
    const encoder = lengthOffset + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
    if (encoder + 24 <= first.end && /^(LAME|Lavc|Lavf)/.test(tagAt(encoder))) {
      const at = encoder + 21;
      paddingSamples = (bytes[at]! << 4) + (bytes[at + 1]! >> 4)
        + ((bytes[at + 1]! & 15) << 8) + bytes[at + 2]!;
    }
  } else if (vbriOffset + 18 <= first.end && tagAt(vbriOffset) === 'VBRI') {
    if (readUint32BE(bytes, vbriOffset + 10) > streamEnd - offset) return undefined;
    declaredFrames = readUint32BE(bytes, vbriOffset + 14);
    declaredVbr = true;
  }

  // Exact frame walk: guarantees accurate duration for CBR & headerless VBR MP3s (e.g., Edge TTS).
  let frameCount = 1;
  let totalSamples = first.samplesPerFrame;
  let end = first.end;
  let isVbr = declaredVbr;
  const MAX_WALK_FRAMES = 100_000;
  while (end < streamEnd && frameCount < MAX_WALK_FRAMES) {
    const frame = readLayer3Frame(bytes, end);
    if (!frame || frame.sampleRate !== first.sampleRate || frame.end > streamEnd) {
      // Allow trailing APEv2/LYRICS/zero padding only if very small and after >= 2 valid frames.
      if (frameCount >= 2 && streamEnd - end <= 16) {
        break;
      }
      return undefined;
    }
    if (frame.bitrate !== first.bitrate) isVbr = true;
    totalSamples += frame.samplesPerFrame;
    frameCount += 1;
    end = frame.end;
  }
  if (frameCount >= MAX_WALK_FRAMES && end < streamEnd) return undefined;
  // Encoders may include the metadata frame in the count or exclude it.
  if (declaredFrames !== undefined) {
    if (!declaredFrames || declaredFrames > frameCount || declaredFrames < frameCount - 1) return undefined;
    frameCount = declaredFrames;
    totalSamples = frameCount * first.samplesPerFrame;
  }

  return {
    codecName: 'mp3',
    sampleRate: first.sampleRate,
    channels: first.channels,
    durationSeconds: totalSamples / first.sampleRate,
    ...(paddingSamples > 0 && paddingSamples < totalSamples && { gaplessSamples: totalSamples - paddingSamples }),
    bitrateKbps: first.bitrate,
    frameCount,
    isVbr,
  };
}

/** Confirm an exact Layer III boundary before selecting the MP3 decode path. */
export function inspectEmbeddedMp3(bytes: Uint8Array): 'none' | 'valid' | 'truncated' {
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 10));
  let offset: number;
  try {
    offset = readId3AudioOffset(prefix);
  } catch {
    return 'none';
  }
  if (offset > 0) {
    const version = prefix[3]!;
    if (version < 2 || version > 4) return 'none';
    if (version === 4 && (prefix[5]! & 0x10)) {
      if (Buffer.from(bytes.subarray(offset, offset + 3)).toString('ascii') !== '3DI') return 'none';
      offset += 10;
    }
  }
  const first = readLayer3Frame(bytes, offset);
  if (!first || first.end > bytes.length) return 'none';
  const streamEnd = bytes.length >= 128 &&
    Buffer.from(bytes.subarray(bytes.length - 128, bytes.length - 125)).toString('ascii') === 'TAG'
    ? bytes.length - 128 : bytes.length;
  if (first.end === streamEnd) return 'valid';
  const second = readLayer3Frame(bytes, first.end);
  if (!second || second.sampleRate !== first.sampleRate) return 'none';
  let end = second.end;
  for (let count = 2; end < streamEnd && count < 10_000; count += 1) {
    const frame = readLayer3Frame(bytes, end);
    if (!frame || frame.sampleRate !== first.sampleRate) return 'truncated';
    end = frame.end;
  }
  return end === streamEnd ? 'valid' : 'truncated';
}
