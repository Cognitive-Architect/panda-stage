import type { ExportEncodeAacRequest, ExportEncodeAacResult } from '../shared/export-types';

const AAC_LC_48K_STEREO_ASC = new Uint8Array([0x11, 0x90]);
const CHUNK_FRAMES = 4096;

/**
 * Encode interleaved 48 kHz stereo Float32 PCM to raw AAC-LC access units via
 * Chromium WebCodecs AudioEncoder (backed by Windows MediaFoundation MFT on win32).
 *
 * Priming-delay note: Empirically verified with a 48 kHz impulse at sample 12,000
 * decoded via FFmpeg that Chromium/MediaFoundation strips its priming samples
 * internally — muxing with `editMediaTime: 0` lands at sample 12,003 (+0.06 ms),
 * whereas adding a synthetic 1024-sample edit list would skew A/V sync by -21.3 ms.
 */
export async function encodeAacWithWebCodecs(
  request: ExportEncodeAacRequest,
): Promise<ExportEncodeAacResult> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return { requestId: request.requestId, ok: false, error: 'WebCodecs AudioEncoder unavailable.' };
  }
  const config: AudioEncoderConfig = {
    codec: 'mp4a.40.2',
    sampleRate: request.sampleRate,
    numberOfChannels: request.channels,
    bitrate: request.bitrate,
  };
  try {
    const support = await AudioEncoder.isConfigSupported(config);
    if (!support.supported) {
      return { requestId: request.requestId, ok: false, error: 'AAC AudioEncoder config unsupported.' };
    }
  } catch (err) {
    return {
      requestId: request.requestId,
      ok: false,
      error: err instanceof Error ? err.message : 'AAC support check failed.',
    };
  }

  const samples = new Float32Array(
    request.pcmBytes.buffer,
    request.pcmBytes.byteOffset,
    request.pcmBytes.byteLength / 4,
  );
  const totalFrames = samples.length / request.channels;
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    return { requestId: request.requestId, ok: false, error: 'Invalid stereo PCM frame count.' };
  }

  const chunks: Uint8Array[] = [];
  const sampleSizes: number[] = [];
  const sampleDurations: number[] = [];
  let totalPayloadBytes = 0;
  let audioSpecificConfig = AAC_LC_48K_STEREO_ASC;
  let encodeError: Error | null = null;

  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const desc = metadata?.decoderConfig?.description;
      if (desc && desc.byteLength >= 2) {
        if (desc instanceof ArrayBuffer) audioSpecificConfig = new Uint8Array(desc).slice();
        else if (ArrayBuffer.isView(desc)) {
          audioSpecificConfig = new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength).slice();
        }
      }
      const raw = new Uint8Array(chunk.byteLength);
      chunk.copyTo(raw);
      chunks.push(raw);
      sampleSizes.push(raw.byteLength);
      // Standard AAC-LC access unit = 1024 samples at sampleRate.
      const durSamples = chunk.duration !== null && chunk.duration > 0
        ? Math.max(1, Math.round((chunk.duration * request.sampleRate) / 1_000_000))
        : 1024;
      sampleDurations.push(durSamples);
      totalPayloadBytes += raw.byteLength;
    },
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  try {
    encoder.configure(config);
    for (let frameOffset = 0; frameOffset < totalFrames; frameOffset += CHUNK_FRAMES) {
      if (encodeError) throw encodeError;
      const frames = Math.min(CHUNK_FRAMES, totalFrames - frameOffset);
      const slice = samples.subarray(
        frameOffset * request.channels,
        (frameOffset + frames) * request.channels,
      );
      const timestampUs = Math.round((frameOffset * 1_000_000) / request.sampleRate);
      const audioData = new AudioData({
        format: 'f32',
        sampleRate: request.sampleRate,
        numberOfFrames: frames,
        numberOfChannels: request.channels,
        timestamp: timestampUs,
        data: slice,
      });
      encoder.encode(audioData);
      audioData.close();
    }
    await encoder.flush();
    if (encodeError) throw encodeError;
  } catch (err) {
    return {
      requestId: request.requestId,
      ok: false,
      error: err instanceof Error ? err.message : 'AAC encode failed.',
    };
  } finally {
    try { encoder.close(); } catch { /* ignore */ }
  }

  if (chunks.length === 0) {
    return { requestId: request.requestId, ok: false, error: 'AAC encoder produced zero frames.' };
  }
  const payload = new Uint8Array(totalPayloadBytes);
  let cursor = 0;
  for (const chunk of chunks) {
    payload.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return {
    requestId: request.requestId,
    ok: true,
    sampleRate: request.sampleRate,
    channels: request.channels,
    audioSpecificConfig,
    sampleDurations,
    sampleSizes,
    payload,
  };
}
