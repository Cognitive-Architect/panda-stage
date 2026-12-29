import { readWaveMetadata } from './wave-audio-metadata';

// Compare the actual mono PCM audition returned by the native decoder, not
// filenames or a guessed classification. This is a coarse acoustic cue only,
// sensitive to the selected interval, not music recognition or semantic search.
export function readAuditionPcm(bytes: Uint8Array) {
  const wave = readWaveMetadata(bytes);
  if (!wave || wave.formatCode !== 1 || wave.bitsPerSample !== 16 ||
      wave.channels !== 1 || wave.sampleRate !== 24_000 || wave.blockAlign !== 2 ||
      wave.dataOffset === null || wave.dataBytes % 2 ||
      wave.dataOffset + wave.dataBytes > bytes.length) return;
  const n = wave.dataBytes / 2;
  if (n < 240 || n > 480_000) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: n }, (_, i) => view.getInt16(wave.dataOffset! + 2 * i, true) / 32768);
}

export function describeAudioAudition(bytes: Uint8Array) {
  const samples = readAuditionPcm(bytes);
  return samples && describeSamples(samples);
}

function describeSamples(samples: Float32Array) {
  const n = samples.length;
  if (n < 240) return;
  const envelope = Array<number>(12).fill(0), counts = Array<number>(12).fill(0);
  let power = 0, crossings = 0, previous = 0;
  for (let i = 0; i < n; i++) {
    const value = samples[i]!;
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


export type SoundTrait = 'any' | 'impact' | 'sustained' | 'bright' | 'low';
export type RecordingMatch = {
  range: { startMs: number; endMs: number };
  sourceMs: number; distance: number; rms: number; crossingRate: number;
};
const perMs = 24;

// Work on 5 ms blocks, keeping a sample-accurate onset inside the first
// audible block. A quiet microphone floor must not hide a later sharp attack.
function attacks(samples: Float32Array) {
  const peaks: { position: number; rise: number }[] = [];
  let baseline = 0, greatest = 0;
  for (let start = 0; start < samples.length; start += 5 * perMs) {
    const end = Math.min(start + 5 * perMs, samples.length);
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]!));
    const rise = peak - baseline;
    if (peak >= 0.003 && rise > peak * 0.2) {
      let first = start;
      while (first < end && Math.abs(samples[first]!) < Math.max(0.003, peak / 10)) first++;
      const position = Math.round(first / perMs);
      const previous = peaks.at(-1);
      if (!previous || position - previous.position > 80) peaks.push({ position, rise });
      else previous.rise = Math.max(previous.rise, rise);
      greatest = Math.max(greatest, rise);
    }
    baseline = Math.max(peak, baseline * 0.85);
  }
  return peaks.filter(row => row.rise >= greatest * 0.05);
}

export function referenceWindow(samples: Float32Array) {
  const features = describeSamples(samples);
  if (!features) throw Error('参考选段没有可比较的声音。');
  return { features, lead: attacks(samples).sort((a,b) => b.rise - a.rise)[0]?.position ?? 0 };
}

export function findAudioWindow(samples: Float32Array, startMs: number, trait: SoundTrait,
  reference?: ReturnType<typeof referenceWindow>): RecordingMatch | undefined {
  const length = reference ? Math.round(reference.features.seconds * 1000) : 2000;
  const lead = reference?.lead ?? 500;
  const duration = Math.round(samples.length / perMs);
  let best: RecordingMatch | undefined;
  for (const { position, rise } of attacks(samples)) {
    const from = Math.max(0, position - lead), to = Math.min(duration, from + length);
    const features = describeSamples(samples.subarray(from * perMs, to * perMs));
    if (!features || position >= to) continue;
    const { rms, crossingRate, envelope } = features;
    const sustain = envelope.reduce((a,b) => a + b) / envelope.length;
    const penalty = trait === 'bright' ? 1 - crossingRate : trait === 'low' ? crossingRate :
      trait === 'sustained' ? 1 - sustain : trait === 'impact' ? (sustain + 1 - rise) / 2 : 1 - rms;
    const distance = reference ? audioAuditionDistance(reference.features, features)
      * (trait === 'any' ? 1 : 1 + 0.15 * penalty) : penalty;
    if (!best || distance < best.distance) best = {
      range: { startMs: startMs + from, endMs: startMs + to },
      sourceMs: startMs + position, distance, rms, crossingRate,
    };
  }
  return best;
}
