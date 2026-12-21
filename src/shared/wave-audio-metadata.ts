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
