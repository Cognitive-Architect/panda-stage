import { readFile } from 'node:fs/promises';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';

export interface ParsedWavInfo {
  readonly codecName: 'pcm_s16le' | 'pcm_s24le' | 'pcm_s32le' | 'pcm_f32le' | 'pcm_u8';
  readonly audioFormat: number; // 1 = PCM, 3 = IEEE Float
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataBytes: number;
  readonly frameCount: number;
  readonly durationSeconds: number;
}

export interface MixedStereoPcm {
  readonly sampleRate: 48_000;
  readonly channels: 2;
  readonly frameCount: number;
  /** Interleaved stereo Float32 samples [L0, R0, L1, R1, ...]. */
  readonly interleaved: Float32Array;
}

const TARGET_SAMPLE_RATE = 48_000;

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/** Parse a RIFF/WAVE header in microseconds without spawning ffprobe. */
export function probeWavBytes(bytes: Uint8Array): ParsedWavInfo {
  if (bytes.byteLength < 44 || readFourCC(bytes, 0) !== 'RIFF' || readFourCC(bytes, 8) !== 'WAVE') {
    throw new Error('Not a valid RIFF/WAVE file.');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let hasFmt = false;
  let dataOffset = -1;
  let dataBytes = 0;

  while (cursor + 8 <= bytes.byteLength) {
    const id = readFourCC(bytes, cursor);
    const size = dv.getUint32(cursor + 4, true);
    const bodyStart = cursor + 8;
    const bodyEnd = Math.min(bytes.byteLength, bodyStart + size);
    if (id === 'fmt ') {
      if (size < 16 || bodyStart + 16 > bytes.byteLength) throw new Error('Truncated WAV fmt chunk.');
      audioFormat = dv.getUint16(bodyStart, true);
      channels = dv.getUint16(bodyStart + 2, true);
      sampleRate = dv.getUint32(bodyStart + 4, true);
      blockAlign = dv.getUint16(bodyStart + 12, true);
      bitsPerSample = dv.getUint16(bodyStart + 14, true);
      if (audioFormat === 0xfffe && size >= 40 && bodyStart + 40 <= bytes.byteLength) {
        // WAVE_FORMAT_EXTENSIBLE: SubFormat GUID first 2 bytes carry PCM(1) or IEEE Float(3)
        audioFormat = dv.getUint16(bodyStart + 24, true);
      }
      hasFmt = true;
    } else if (id === 'data') {
      dataOffset = bodyStart;
      dataBytes = bodyEnd - bodyStart;
      if (hasFmt) break;
    }
    // Chunks are word-aligned (padded to even byte boundary)
    cursor = bodyStart + size + (size & 1);
  }

  if (!hasFmt || dataOffset < 0 || channels < 1 || sampleRate < 1 || blockAlign < 1) {
    throw new Error('Incomplete WAV chunks.');
  }

  let codecName: ParsedWavInfo['codecName'];
  if (audioFormat === 1 && bitsPerSample === 16) codecName = 'pcm_s16le';
  else if (audioFormat === 1 && bitsPerSample === 24) codecName = 'pcm_s24le';
  else if (audioFormat === 1 && bitsPerSample === 32) codecName = 'pcm_s32le';
  else if (audioFormat === 1 && bitsPerSample === 8) codecName = 'pcm_u8';
  else if (audioFormat === 3 && bitsPerSample === 32) codecName = 'pcm_f32le';
  else throw new Error(`Unsupported WAV format (${audioFormat}/${bitsPerSample}-bit).`);

  const frameCount = Math.floor(dataBytes / blockAlign);
  return {
    codecName,
    audioFormat,
    sampleRate,
    channels,
    bitsPerSample,
    dataOffset,
    dataBytes: frameCount * blockAlign,
    frameCount,
    durationSeconds: frameCount / sampleRate,
  };
}

function decodeWavToStereoFloat32(bytes: Uint8Array, info: ParsedWavInfo): Float32Array {
  const { frameCount, channels, codecName, dataOffset } = info;
  const out = new Float32Array(frameCount * 2);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, info.dataBytes);

  const readSample = (bytePos: number): number => {
    switch (codecName) {
      case 'pcm_s16le': return dv.getInt16(bytePos, true) / 32768;
      case 'pcm_f32le': return dv.getFloat32(bytePos, true);
      case 'pcm_s32le': return dv.getInt32(bytePos, true) / 2147483648;
      case 'pcm_u8': return (bytes[dataOffset + bytePos]! - 128) / 128;
      case 'pcm_s24le': {
        const b0 = bytes[dataOffset + bytePos]!;
        const b1 = bytes[dataOffset + bytePos + 1]!;
        const b2 = bytes[dataOffset + bytePos + 2]!;
        let val = (b2 << 16) | (b1 << 8) | b0;
        if (val & 0x800000) val |= 0xff000000;
        return val / 8388608;
      }
    }
  };

  const bytesPerSample = info.bitsPerSample / 8;
  const stride = channels * bytesPerSample;
  if (channels === 1) {
    // Match FFmpeg libswresample equal-power mono-to-stereo upmix matrix (1 / sqrt(2) per channel).
    for (let i = 0; i < frameCount; i++) {
      const s = readSample(i * stride) * Math.SQRT1_2;
      out[i * 2] = s;
      out[i * 2 + 1] = s;
    }
  } else {
    for (let i = 0; i < frameCount; i++) {
      const base = i * stride;
      out[i * 2] = readSample(base);
      out[i * 2 + 1] = readSample(base + bytesPerSample);
    }
  }
  return out;
}

function evaluateEnvelopeGain(
  points: ReadonlyArray<{ timeMs: number; gain: number }> | undefined,
  timeMs: number,
): number {
  if (!points || points.length === 0) return 1;
  if (points.length === 1) return points[0]!.gain;
  if (timeMs <= points[0]!.timeMs) return points[0]!.gain;
  const last = points[points.length - 1]!;
  if (timeMs >= last.timeMs) return last.gain;
  // Binary search segment containing timeMs
  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.timeMs <= timeMs) lo = mid;
    else hi = mid;
  }
  const a = points[lo]!;
  const b = points[hi]!;
  const span = b.timeMs - a.timeMs;
  if (span <= 0) return b.gain;
  const t = (timeMs - a.timeMs) / span;
  return a.gain + (b.gain - a.gain) * t;
}

/**
 * Sample-accurate pure-TS 48 kHz stereo Float32 mixer for ExportAudioMixPlan when all
 * sources are uncompressed WAV files. Returns `null` if any clip is non-WAV or unsupported,
 * allowing seamless fallback to FFmpeg.
 */
export async function mixWavAudioPlanToStereoFloat32(
  plan: ExportAudioMixPlan,
  signal?: AbortSignal,
): Promise<MixedStereoPcm | null> {
  signal?.throwIfAborted();
  const mixDurationMs = plan.preserveSilentTail
    ? plan.durationMs
    : plan.clips.reduce((latest, clip) => Math.max(latest, clip.endMs), 0);
  const totalFrames = Math.max(0, Math.round(mixDurationMs * (TARGET_SAMPLE_RATE / 1000)));
  const out = new Float32Array(totalFrames * 2);
  if (plan.clips.length === 0) {
    return { sampleRate: TARGET_SAMPLE_RATE, channels: 2, frameCount: totalFrames, interleaved: out };
  }

  // Load and decode each unique source WAV at most once.
  const decodedCache = new Map<string, { sampleRate: number; frameCount: number; stereo: Float32Array }>();
  for (const clip of plan.clips) {
    if (decodedCache.has(clip.sourcePath)) continue;
    signal?.throwIfAborted();
    try {
      const raw = Uint8Array.from(await readFile(clip.sourcePath));
      const info = probeWavBytes(raw);
      // FFmpeg understands the channel layout and downmixes centre dialogue and surrounds.
      if (info.channels > 2) return null;
      decodedCache.set(clip.sourcePath, {
        sampleRate: info.sampleRate,
        frameCount: info.frameCount,
        stereo: decodeWavToStereoFloat32(raw, info),
      });
    } catch {
      return null;
    }
  }

  for (const clip of plan.clips) {
    signal?.throwIfAborted();
    const src = decodedCache.get(clip.sourcePath);
    if (!src) return null;
    const clipDurationMs = clip.endMs - clip.startMs;
    if (clipDurationMs <= 0) continue;

    const dstStartFrame = Math.round(clip.startMs * (TARGET_SAMPLE_RATE / 1000));
    const dstFrameCount = Math.round(clipDurationMs * (TARGET_SAMPLE_RATE / 1000));
    const rate = clip.playbackRate ?? 1;
    const srcOffsetFrames = clip.sourceOffsetMs * (src.sampleRate / 1000);
    const srcSpanMs = clip.sourceEndMs !== undefined
      ? clip.sourceEndMs - clip.sourceOffsetMs
      : clipDurationMs * rate;
    const srcSpanFrames = Math.max(0, srcSpanMs * (src.sampleRate / 1000));
    const srcStep = (src.sampleRate / TARGET_SAMPLE_RATE) * rate;
    const points = clip.gainEnvelope;
    const hasEnvelope = Boolean(points && points.length > 1);
    const staticGain = clip.volume * (points?.[0]?.gain ?? 1);
    const reverse = Boolean(clip.reverse);
    const maxSrcFrame = src.frameCount - 1;
    const srcStereo = src.stereo;

    for (let i = 0; i < dstFrameCount; i++) {
      const dstFrame = dstStartFrame + i;
      if (dstFrame < 0 || dstFrame >= totalFrames) continue;
      const localSrcOffset = i * srcStep;
      if (localSrcOffset >= srcSpanFrames) break;
      const pos = reverse
        ? srcOffsetFrames + Math.max(0, srcSpanFrames - 1 - localSrcOffset)
        : srcOffsetFrames + localSrcOffset;
      if (pos < 0 || pos > maxSrcFrame) continue;

      const idx0 = Math.floor(pos);
      const idx1 = Math.min(maxSrcFrame, idx0 + 1);
      const frac = pos - idx0;
      const s0 = idx0 * 2;
      const s1 = idx1 * 2;
      const l = srcStereo[s0]! + (srcStereo[s1]! - srcStereo[s0]!) * frac;
      const r = srcStereo[s0 + 1]! + (srcStereo[s1 + 1]! - srcStereo[s0 + 1]!) * frac;

      const gain = hasEnvelope
        ? clip.volume * evaluateEnvelopeGain(points, (i * 1000) / TARGET_SAMPLE_RATE)
        : staticGain;

      const d = dstFrame * 2;
      out[d] = out[d]! + l * gain;
      out[d + 1] = out[d + 1]! + r * gain;
    }
  }

  return { sampleRate: TARGET_SAMPLE_RATE, channels: 2, frameCount: totalFrames, interleaved: out };
}

/** Encode interleaved stereo Float32 PCM to a standard 16-bit PCM RIFF/WAVE buffer. */
export function encodeStereoPcm16Wav(interleaved: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const sampleCount = interleaved.length;
  const dataBytes = sampleCount * 2;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, 36 + dataBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt " chunk
  dv.setUint32(16, 16, true); // fmt chunk size
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 2, true); // stereo
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 4, true); // byteRate
  dv.setUint16(32, 4, true); // blockAlign
  dv.setUint16(34, 16, true); // bitsPerSample
  out.set([0x64, 0x61, 0x74, 0x61], 36); // data
  dv.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < sampleCount; i++) {
    const clamped = Math.max(-1, Math.min(1, interleaved[i]!));
    const s16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    dv.setInt16(off, Math.max(-32768, Math.min(32767, s16)), true);
    off += 2;
  }
  return out;
}
