/** Short speech previews use waveform similarity overlap-add. Pick one alignment
 * for all channels. The output clock stays fixed even when a match moves. */
export function previewSpeechTempo(input: AudioBuffer, startMs: number, durationMs: number, rate: number,
  create: (channels: number, frames: number, sampleRate: number) => AudioBuffer) {
  const hz = input.sampleRate;
  const first = Math.max(0, Math.floor(startMs * hz / 1000));
  const count = Math.min(input.length - first, Math.round(durationMs * hz / 1000));
  const length = Math.max(1, Math.round(count / rate));
  const output = create(input.numberOfChannels, length, hz);
  const channels = Array.from({ length: input.numberOfChannels }, (_, i) => ({
    src: input.getChannelData(i).subarray(first, first + count), dst: output.getChannelData(i),
  }));
  const hop = Math.max(1, Math.round(hz * 0.02));
  const overlap = Math.max(1, Math.round(hz * 0.01));
  const search = Math.round(hz * 0.006);
  const stride = Math.max(1, Math.floor(hz / 8000));
  const guide = channels[0]!;
  for (let out = 0; out < length; out += hop) {
    const span = Math.min(hop + overlap, length - out, count);
    const fade = out === 0 ? 0 : Math.min(overlap, span);
    const center = Math.min(count - span, Math.round(out * rate));
    let best = center, error = Infinity;
    if (fade) {
      // Coarse search near the desired source clock, then refine to one sample.
      const score = (pos: number) => {
        let cost = 1e-10 * Math.abs(center - pos);
        for (let i = 0; i < fade && cost < error; i += stride) {
          const delta = guide.dst[out + i]! - guide.src[pos + i]!;
          cost += delta * delta;
        }
        if (cost < error) { best = pos; error = cost; }
      };
      score(center);
      for (let pos = Math.max(0, center - search); pos <= Math.min(count - span, center + search); pos += stride) score(pos);
      const coarse = best;
      for (let pos = Math.max(0, coarse - stride); pos <= Math.min(count - span, coarse + stride); pos++) score(pos);
    }
    for (const { src, dst } of channels) {
      for (let i = 0; i < fade; i++) {
        const weight = i / fade;
        dst[out + i] = dst[out + i]! * (1 - weight) + src[best + i]! * weight;
      }
      dst.set(src.subarray(best + fade, best + span), out + fade);
    }
  }
  return output;
}
