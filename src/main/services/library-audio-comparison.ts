import { readWaveMetadata } from '../../shared/wave-audio-metadata';

// Compare the actual mono PCM audition returned by the native decoder, not
// filenames or a guessed classification. This is a coarse acoustic cue only,
// sensitive to the selected interval, not music recognition or semantic search.
export function describeAudioAudition(bytes: Uint8Array) {
  const wave = readWaveMetadata(bytes);
  if (!wave || wave.formatCode !== 1 || wave.bitsPerSample !== 16 ||
      wave.channels !== 1 || wave.sampleRate !== 24_000 || wave.blockAlign !== 2 ||
      wave.dataOffset === null || wave.dataBytes % 2 ||
      wave.dataOffset + wave.dataBytes > bytes.length) return;
  const n = wave.dataBytes / 2;
  if (n < 240 || n > 480_000) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const envelope = Array<number>(12).fill(0), counts = Array<number>(12).fill(0);
  let power = 0, crossings = 0, previous = 0;
  for (let i = 0; i < n; i++) {
    const value = view.getInt16(wave.dataOffset + 2 * i, true) / 32768;
    const bucket = Math.floor(i * envelope.length / n);
    envelope[bucket]! += value * value;
    counts[bucket]!++;
    power += value * value;
    if (i && (value >= 0) !== (previous >= 0)) crossings++;
    previous = value;
  }
  const rms = Math.sqrt(power / n);
  if (rms < 0.001) return; // silence is not a reliable similarity reference
  const peaks = envelope.map((sum, i) => Math.sqrt(sum / counts[i]!));
  const max = Math.max(...peaks);
  return { envelope: peaks.map(peak => peak / max), crossingRate: crossings / n, rms, seconds: n / 24_000 };
}

export function audioAuditionDistance(a: NonNullable<ReturnType<typeof describeAudioAudition>>, b: typeof a) {
  const envelope = a.envelope.reduce((sum, peak, i) => sum + Math.abs(peak - b.envelope[i]!), 0) / a.envelope.length;
  const crossings = Math.abs(a.crossingRate - b.crossingRate) / Math.max(0.001, a.crossingRate, b.crossingRate);
  const level = Math.abs(a.rms - b.rms) / Math.max(a.rms, b.rms);
  const duration = Math.abs(a.seconds - b.seconds) / Math.max(a.seconds, b.seconds);
  return Math.min(1, 0.4 * envelope + 0.3 * crossings + 0.1 * level + 0.2 * duration);
}
