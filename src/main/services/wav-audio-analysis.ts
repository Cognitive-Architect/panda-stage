import { MOUTH_POSE_SAMPLE_RATE } from '../../shared/mouth-pose-analysis-api';
import { probeWavBytes, type ParsedWavInfo } from './audio-inprocess-mixer';

export interface WavSilenceAnalysisResult {
  readonly leadingSilenceEndSeconds: number;
  readonly silenceStartsSeconds: number[];
  readonly silenceEndsSeconds: number[];
}

const DEFAULT_NOISE_DB = -50;
const DEFAULT_MIN_SILENCE_SECONDS = 0.05;
const SILENCE_AMPLITUDE_THRESHOLD = Math.pow(10, DEFAULT_NOISE_DB / 20); // ~0.00316227766
// For pcm_s16le, |s / 32768| < 0.00316227766 iff |s| <= 103.
const SILENCE_S16_MAX = Math.floor(SILENCE_AMPLITUDE_THRESHOLD * 32768);

function readNormalizedSample(
  bytes: Uint8Array,
  dv: DataView,
  codecName: ParsedWavInfo['codecName'],
  dataOffset: number,
  bytePos: number,
): number {
  switch (codecName) {
    case 'pcm_s16le':
      return dv.getInt16(bytePos, true) / 32768;
    case 'pcm_f32le':
      return dv.getFloat32(bytePos, true);
    case 'pcm_s32le':
      return dv.getInt32(bytePos, true) / 2147483648;
    case 'pcm_u8':
      return (bytes[dataOffset + bytePos]! - 128) / 128;
    case 'pcm_s24le': {
      const b0 = bytes[dataOffset + bytePos]!;
      const b1 = bytes[dataOffset + bytePos + 1]!;
      const b2 = bytes[dataOffset + bytePos + 2]!;
      let val = (b2 << 16) | (b1 << 8) | b0;
      if (val & 0x800000) val |= 0xff000000;
      return val / 8388608;
    }
  }
}

/**
 * In-process WAV silence detector matching FFmpeg's
 * `-af silencedetect=noise=-50dB:d=0.05` (sample-peak across all channels).
 */
export function detectWavSilences(
  bytes: Uint8Array,
  noiseAmplitude = SILENCE_AMPLITUDE_THRESHOLD,
  minSilenceSeconds = DEFAULT_MIN_SILENCE_SECONDS,
): WavSilenceAnalysisResult {
  const info = probeWavBytes(bytes);
  const { frameCount, channels, sampleRate, codecName, dataOffset, dataBytes } = info;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, dataBytes);
  const minSilentFrames = Math.max(1, Math.round(minSilenceSeconds * sampleRate));

  const silenceStartsSeconds: number[] = [];
  const silenceEndsSeconds: number[] = [];
  let silentRunStart = -1;
  let inSilence = false;

  if (codecName === 'pcm_s16le' && noiseAmplitude === SILENCE_AMPLITUDE_THRESHOLD) {
    const frameStride = channels * 2;
    for (let f = 0; f < frameCount; f++) {
      const base = f * frameStride;
      let isSilent = true;
      for (let ch = 0; ch < channels; ch++) {
        const sample = dv.getInt16(base + ch * 2, true);
        if (sample > SILENCE_S16_MAX || sample < -SILENCE_S16_MAX) {
          isSilent = false;
          break;
        }
      }
      if (isSilent) {
        if (silentRunStart < 0) silentRunStart = f;
        if (!inSilence && f - silentRunStart + 1 >= minSilentFrames) {
          inSilence = true;
          silenceStartsSeconds.push(silentRunStart / sampleRate);
        }
      } else {
        if (inSilence) {
          silenceEndsSeconds.push(f / sampleRate);
          inSilence = false;
        }
        silentRunStart = -1;
      }
    }
  } else {
    const bytesPerSample = info.bitsPerSample / 8;
    const frameStride = channels * bytesPerSample;
    for (let f = 0; f < frameCount; f++) {
      const base = f * frameStride;
      let isSilent = true;
      for (let ch = 0; ch < channels; ch++) {
        const s = readNormalizedSample(bytes, dv, codecName, dataOffset, base + ch * bytesPerSample);
        if (Math.abs(s) >= noiseAmplitude) {
          isSilent = false;
          break;
        }
      }
      if (isSilent) {
        if (silentRunStart < 0) silentRunStart = f;
        if (!inSilence && f - silentRunStart + 1 >= minSilentFrames) {
          inSilence = true;
          silenceStartsSeconds.push(silentRunStart / sampleRate);
        }
      } else {
        if (inSilence) {
          silenceEndsSeconds.push(f / sampleRate);
          inSilence = false;
        }
        silentRunStart = -1;
      }
    }
  }

  const hasLeadingSilence =
    (silenceStartsSeconds[0] ?? Number.POSITIVE_INFINITY) <= 0.001 &&
    Number.isFinite(silenceEndsSeconds[0]);
  return {
    leadingSilenceEndSeconds: hasLeadingSilence ? (silenceEndsSeconds[0] ?? 0) : 0,
    silenceStartsSeconds,
    silenceEndsSeconds,
  };
}

/**
 * In-process WAV slice + mono downmix + anti-aliased 8kHz s16le resampler
 * matching `ffmpeg -ss <start> -i <wav> -t <dur> -ac 1 -ar 8000 -c:a pcm_s16le -f s16le`.
 */
export function decodeWavMouthPosePcm(
  bytes: Uint8Array,
  startMs: number,
  durationMs: number,
): Buffer {
  const info = probeWavBytes(bytes);
  const { frameCount, channels, sampleRate, codecName, dataOffset, dataBytes } = info;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + dataOffset, dataBytes);
  const bytesPerSample = info.bitsPerSample / 8;
  const frameStride = channels * bytesPerSample;

  const startFrame = Math.min(frameCount, Math.max(0, Math.round((startMs / 1000) * sampleRate)));
  const remainingSrcFrames = frameCount - startFrame;
  const requestedOutSamples = Math.round((durationMs * MOUTH_POSE_SAMPLE_RATE) / 1000);
  const availableOutSamples = Math.floor((remainingSrcFrames * MOUTH_POSE_SAMPLE_RATE) / sampleRate);
  const outSamples = Math.max(0, Math.min(requestedOutSamples, availableOutSamples));
  if (outSamples === 0) return Buffer.alloc(0);

  const ratio = sampleRate / MOUTH_POSE_SAMPLE_RATE;
  const kernelHalf = ratio > 1 ? Math.min(32, Math.max(8, Math.ceil(4 * ratio))) : 1;
  const srcWinStart = Math.max(0, startFrame - kernelHalf);
  const srcWinEnd = Math.min(
    frameCount,
    Math.ceil(startFrame + (outSamples - 1) * ratio) + kernelHalf + 2,
  );
  const winLen = srcWinEnd - srcWinStart;
  const mono = new Float32Array(winLen);

  if (codecName === 'pcm_s16le') {
    if (channels === 1) {
      for (let i = 0; i < winLen; i++) {
        mono[i] = dv.getInt16((srcWinStart + i) * 2, true) / 32768;
      }
    } else {
      const invCh = 1 / channels;
      for (let i = 0; i < winLen; i++) {
        const base = (srcWinStart + i) * frameStride;
        let sum = 0;
        for (let ch = 0; ch < channels; ch++) sum += dv.getInt16(base + ch * 2, true);
        mono[i] = (sum * invCh) / 32768;
      }
    }
  } else {
    const invCh = 1 / channels;
    for (let i = 0; i < winLen; i++) {
      const base = (srcWinStart + i) * frameStride;
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        sum += readNormalizedSample(bytes, dv, codecName, dataOffset, base + ch * bytesPerSample);
      }
      mono[i] = sum * invCh;
    }
  }

  const out = Buffer.allocUnsafe(outSamples * 2);
  if (sampleRate === MOUTH_POSE_SAMPLE_RATE) {
    const baseOffset = startFrame - srcWinStart;
    for (let i = 0; i < outSamples; i++) {
      const v = mono[baseOffset + i] ?? 0;
      const clamped = Math.max(-1, Math.min(1, v));
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(clamped * 32767))), i * 2);
    }
    return out;
  }

  if (ratio > 1) {
    // Anti-aliasing Hann-windowed sinc low-pass decimation filter (cutoff 0.45 * 8kHz)
    const cutoff = 0.45 / ratio;
    const twoPiCutoff = 2 * Math.PI * cutoff;
    const invHalf = 1 / kernelHalf;
    for (let i = 0; i < outSamples; i++) {
      const srcPos = startFrame + i * ratio - srcWinStart;
      const center = Math.round(srcPos);
      const lo = Math.max(0, center - kernelHalf);
      const hi = Math.min(winLen - 1, center + kernelHalf);
      let acc = 0;
      let weightSum = 0;
      for (let k = lo; k <= hi; k++) {
        const dx = k - srcPos;
        const absDx = Math.abs(dx);
        if (absDx >= kernelHalf) continue;
        const win = 0.5 * (1 + Math.cos(Math.PI * absDx * invHalf));
        const sinc = absDx < 1e-7 ? 1 : Math.sin(twoPiCutoff * dx) / (twoPiCutoff * dx);
        const w = win * sinc;
        acc += mono[k]! * w;
        weightSum += w;
      }
      const v = weightSum > 0 ? acc / weightSum : 0;
      const clamped = Math.max(-1, Math.min(1, v));
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(clamped * 32767))), i * 2);
    }
  } else {
    // Upsampling (< 8kHz source): linear interpolation
    for (let i = 0; i < outSamples; i++) {
      const srcPos = startFrame + i * ratio - srcWinStart;
      const i0 = Math.max(0, Math.min(winLen - 1, Math.floor(srcPos)));
      const i1 = Math.min(winLen - 1, i0 + 1);
      const frac = srcPos - i0;
      const v = mono[i0]! + (mono[i1]! - mono[i0]!) * frac;
      const clamped = Math.max(-1, Math.min(1, v));
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(clamped * 32767))), i * 2);
    }
  }
  return out;
}
