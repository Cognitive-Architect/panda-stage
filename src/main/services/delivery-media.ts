import { DeliveryMediaSchema, type DeliveryMedia } from '../../shared/export-review';
import type { VideoProbeResult } from '../../shared/ffmpeg-types';

export function deliveryMedia(probe: VideoProbeResult): DeliveryMedia | undefined {
  const warnings: DeliveryMedia['warnings'] = [];
  const media: DeliveryMedia = { width: probe.width, height: probe.height, fps: probe.fps, frames: probe.frameCount,
    durationMs: Math.round(probe.durationSeconds * 1000), video: probe.codecName, audio: probe.audioCodecName, warnings };
  if (probe.hasAudio) {
    // Container start/length differences are cues for review. A real lip-sync
    // judgment still requires watching the scene and listening to the line.
    const tolerance = Math.max(80, 2000 / probe.fps);
    if (probe.audioStartSeconds !== null && Number.isFinite(probe.audioStartSeconds) && Number.isFinite(probe.videoStartSeconds)) {
      media.audioOffsetMs = Math.round((probe.audioStartSeconds - probe.videoStartSeconds!) * 1000);
      if (Math.abs(media.audioOffsetMs) > tolerance) warnings.push('AUDIO_OFFSET');
    }
    if (probe.audioDurationSeconds !== null && Number.isFinite(probe.audioDurationSeconds)) {
      media.audioLengthDeltaMs = Math.round((probe.audioDurationSeconds - probe.durationSeconds) * 1000);
      if (Math.abs(media.audioLengthDeltaMs) > tolerance) warnings.push('AUDIO_LENGTH');
    }
  }
  return DeliveryMediaSchema.safeParse(media).data;
}
