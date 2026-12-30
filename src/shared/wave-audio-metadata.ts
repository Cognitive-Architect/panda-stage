export interface WaveAudioMetadata {
  channels: number;
  sampleRate: number;
  blockAlign: number;
  durationSeconds: number;
  formatCode: number;
  bitsPerSample: number;
  dataBytes: number;
  dataOffset: number | null;
  formatChunkEnd: number | null;
  canonicalPcmChunks: boolean;
}

/** Only an ordinary two-chunk PCM16 file can skip external probing. */
export function readCanonicalPcm16(bytes: Uint8Array, fileLength: number): WaveAudioMetadata | undefined {
  const wave = readWaveMetadata(bytes.subarray(0, 44), fileLength);
  if (!wave?.canonicalPcmChunks || wave.dataOffset !== 44 || wave.formatCode !== 1 ||
      wave.bitsPerSample !== 16 || wave.channels > 2 || wave.sampleRate < 8000 || wave.sampleRate > 192000) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(16, true) !== 16 || view.getUint32(28, true) !== wave.sampleRate * wave.blockAlign) return;
  return wave;
}

/** A complete buffer, or the header and byte length of a plain PCM file. */
export function readWaveMetadata(bytes: Uint8Array, fileLength = bytes.byteLength): WaveAudioMetadata | null {
  if (bytes.byteLength < 44 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' ||
      String.fromCharCode(...bytes.subarray(8, 12)) !== 'WAVE') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let formatCode = 0;
  let bitsPerSample = 0;
  let dataBytes = 0;
  let dataOffset: number | null = null;
  let formatChunkEnd: number | null = null;
  let dataChunkCount = 0;
  let chunkCount = 0;
  let firstChunkId = '';
  let secondChunkId = '';
  let dataChunkEnd: number | null = null;
  let completeChunks = true;
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const id = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const chunkBytes = view.getUint32(offset + 4, true);
    const contentOffset = offset + 8;
    chunkCount += 1;
    if (chunkCount === 1) firstChunkId = id;
    else if (chunkCount === 2) secondChunkId = id;
    if (id === 'fmt ' && chunkBytes >= 16 && contentOffset + 16 <= bytes.byteLength) {
      formatCode = view.getUint16(contentOffset, true);
      channels = view.getUint16(contentOffset + 2, true);
      sampleRate = view.getUint32(contentOffset + 4, true);
      blockAlign = view.getUint16(contentOffset + 12, true);
      bitsPerSample = view.getUint16(contentOffset + 14, true);
    } else if (id === 'data') {
      dataChunkCount += 1;
      dataOffset ??= contentOffset;
      dataChunkEnd = contentOffset + chunkBytes + (chunkBytes % 2);
      dataBytes += Math.min(chunkBytes, Math.max(0, fileLength - contentOffset));
    }
    const next = contentOffset + chunkBytes + (chunkBytes % 2);
    if (next <= offset || next > fileLength) {
      completeChunks = false;
      break;
    }
    if (id === 'fmt ') formatChunkEnd = next;
    offset = next;
  }
  if (channels <= 0 || sampleRate <= 0 || blockAlign <= 0 || dataBytes <= 0) return null;
  const pcmWidthValid = bitsPerSample > 0 && bitsPerSample % 8 === 0 &&
    blockAlign === channels * (bitsPerSample / 8);
  const canonicalPcmChunks = completeChunks && chunkCount === 2 && firstChunkId === 'fmt ' &&
    secondChunkId === 'data' && dataChunkCount === 1 && dataOffset !== null && formatChunkEnd !== null &&
    dataChunkEnd === fileLength && view.getUint32(4, true) + 8 === fileLength &&
    (formatCode === 1 || formatCode === 3) && pcmWidthValid && dataBytes % blockAlign === 0;
  if (bytes.byteLength !== fileLength && !canonicalPcmChunks) return null;
  return { channels, sampleRate, blockAlign, durationSeconds: dataBytes / blockAlign / sampleRate,
    formatCode, bitsPerSample, dataBytes, dataOffset, formatChunkEnd, canonicalPcmChunks };
}

/** A cumulative observation WAV must be a bit-exact prefix on the same
 * 48 kHz sample clock, never another mix with different edge processing. */
export function clipObservationPcmPrefix(bytes: Uint8Array, frameCount: number, fps: number, fullFrameCount?: number): Uint8Array {
  const samples = frameCount * 48000 / fps;
  const wave = readWaveMetadata(bytes);
  if (!Number.isSafeInteger(samples) || samples <= 0 || !wave || wave.sampleRate !== 48000 ||
      wave.formatCode !== 1 || wave.bitsPerSample !== 16 || wave.channels > 2 ||
      wave.blockAlign !== wave.channels * 2 || wave.dataOffset === null) throw new Error('No exact PCM observation clock.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // FFmpeg may include an INFO chunk. Require one complete format/data pair
  // and an exact RIFF length; reject ambiguous or clipped data chunks.
  let formats = 0, data = 0, offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') formats++;
    if (id === 'data') data++;
    offset += 8 + size + size % 2;
  }
  const count = samples * wave.blockAlign;
  if (view.getUint32(4, true) + 8 !== bytes.length || offset !== bytes.length || formats !== 1 || data !== 1 ||
      wave.dataOffset + wave.dataBytes > bytes.length || wave.dataBytes % wave.blockAlign !== 0 ||
      count > wave.dataBytes || (fullFrameCount !== undefined && wave.dataBytes !== fullFrameCount * 48000 / fps * wave.blockAlign)) throw new Error('Incomplete observation PCM.');
  const result = new Uint8Array(44 + count);
  const header = new DataView(result.buffer);
  for (const [index, name] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']] as const) {
    for (let i = 0; i < name.length; i++) result[index + i] = name.charCodeAt(i);
  }
  header.setUint32(4, 36 + count, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, wave.channels, true);
  header.setUint32(24, 48000, true);
  header.setUint32(28, 48000 * wave.blockAlign, true);
  header.setUint16(32, wave.blockAlign, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, count, true);
  result.set(bytes.subarray(wave.dataOffset, wave.dataOffset + count), 44);
  return result;
}

/** Measure digital rails in the complete, exact-duration retained observation WAV.
 * Full-scale integer samples are evidence, not proof of clipping cause or listening. */
export function measureObservationPcm16(bytes: Uint8Array, durationMs: number) {
  const pcm = clipObservationPcmPrefix(bytes, durationMs, 1000, durationMs);
  const wave = readCanonicalPcm16(pcm, pcm.byteLength)!;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peakMagnitude = 0, railSamples = 0;
  let firstRailSampleFrame: number | undefined;
  for (let offset = 44; offset < pcm.byteLength; offset += 2) {
    const value = view.getInt16(offset, true);
    peakMagnitude = Math.max(peakMagnitude, Math.abs(value));
    if (value === -32768 || value === 32767) {
      railSamples++;
      firstRailSampleFrame ??= Math.floor((offset - 44) / wave.blockAlign);
    }
  }
  return { channels: wave.channels, sampleRate: 48000 as const, sampleFrames: wave.dataBytes / wave.blockAlign,
    peakMagnitude, railSamples, firstRailSampleFrame };
}
