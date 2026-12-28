import type { ReferenceMediaRange } from '../../shared/asset-import-api';
import { z } from 'zod';

export const FLA_NATIVE_VIDEO_MAX_FRAMES = 1_200;
export const FLA_NATIVE_VIDEO_MAX_PIXELS = 1_920 * 1_080;
const MAX_SECONDS = 60;

const NumberField = z.union([
  z.number(),
  z.string().regex(/^-?\d+$/u).transform(Number),
]);
const SafeInteger = z.number().int().safe();
const IntegerField = NumberField.pipe(SafeInteger);
const StreamSchema = z.object({
  index: NumberField.pipe(SafeInteger.nonnegative()),
  codec_name: z.enum(['h264', 'vp9', 'vp8', 'mpeg4', 'gif']),
  width: NumberField.pipe(SafeInteger.positive()),
  height: NumberField.pipe(SafeInteger.positive()),
  time_base: z.string().regex(/^[1-9]\d*\/[1-9]\d*$/u),
  start_pts: IntegerField.optional(),
  duration_ts: NumberField.pipe(SafeInteger.positive()).optional(),
  nb_frames: NumberField.pipe(SafeInteger.positive()).optional(),
  side_data_list: z.array(z.object({ rotation: NumberField.optional() })).optional(),
  tags: z.object({ alpha_mode: z.string().optional(), ALPHA_MODE: z.string().optional() }).optional(),
});
const StreamsSchema = z.object({
  streams: z.array(z.object({
    codec_type: z.string(),
    disposition: z.object({ attached_pic: z.number() }).optional(),
  }).passthrough()),
});
const FrameSchema = z.object({
  best_effort_timestamp: IntegerField,
  pkt_duration: NumberField.pipe(SafeInteger.nonnegative()).optional(),
  duration: NumberField.pipe(SafeInteger.nonnegative()).optional(),
});
const FramesSchema = z.object({
  frames: z.array(FrameSchema).min(1).max(FLA_NATIVE_VIDEO_MAX_FRAMES),
});

export function readFlaNativeVideoStream(value: unknown, allowGif = false, range?: ReferenceMediaRange) {
  const decoded = StreamsSchema.parse(value);
  const videos = decoded.streams.filter(
    (stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1,
  );
  if (videos.length !== 1) throw new Error('Embedded video must have one playable video stream.');
  const stream = StreamSchema.parse(videos[0]);
  if (stream.codec_name === 'gif' && !allowGif) throw new Error('GIF is a standalone reference format.');
  const [numerator, denominator] = stream.time_base.split('/').map(Number);
  const startTick = stream.start_pts ?? 0;
  const durationTicks = stream.duration_ts;
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) ||
      stream.width * stream.height > FLA_NATIVE_VIDEO_MAX_PIXELS ||
      (!range && stream.nb_frames !== undefined && stream.nb_frames > FLA_NATIVE_VIDEO_MAX_FRAMES) ||
      (durationTicks !== undefined && (
        (!range && durationTicks * numerator! / denominator! > MAX_SECONDS) ||
        !Number.isSafeInteger(startTick + durationTicks)
      ))) {
    throw new Error('Embedded video exceeds the supported timing or frame size.');
  }
  const audioStreams = decoded.streams.filter((candidate) => candidate.codec_type === 'audio');
  const firstAudio = audioStreams[0] as
    | { index?: unknown; start_pts?: unknown; time_base?: unknown; start_time?: unknown }
    | undefined;
  let audioStreamIndex: number | undefined;
  let audioStartSeconds: number | undefined;
  if (firstAudio) {
    const parsedIndex = NumberField.pipe(SafeInteger.nonnegative()).safeParse(firstAudio.index);
    if (parsedIndex.success) audioStreamIndex = parsedIndex.data;
    const parsedAudioPts = IntegerField.safeParse(firstAudio.start_pts);
    const parsedAudioTb = z.string().regex(/^[1-9]\d*\/[1-9]\d*$/u).safeParse(firstAudio.time_base);
    if (parsedAudioPts.success && parsedAudioTb.success) {
      const [aNum, aDen] = parsedAudioTb.data.split('/').map(Number);
      if (aNum && aDen) audioStartSeconds = (parsedAudioPts.data * aNum) / aDen;
    } else if (typeof firstAudio.start_time === 'string' && Number.isFinite(Number(firstAudio.start_time))) {
      audioStartSeconds = Number(firstAudio.start_time);
    }
  }
  // FFmpeg autorotates decoded frames from the selected stream's display matrix.
  const rotation = stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  const swapAxes = Math.abs(rotation % 180) === 90;
  return {
    streamIndex: stream.index,
    ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
    ...(audioStartSeconds !== undefined ? { audioStartSeconds } : {}),
    codec: stream.codec_name,
    ...((stream.codec_name === 'vp8' || stream.codec_name === 'vp9') && (stream.tags?.alpha_mode ?? stream.tags?.ALPHA_MODE) === '1'
      ? { alphaMode: true as const } : {}),
    width: swapAxes ? stream.height : stream.width,
    height: swapAxes ? stream.width : stream.height,
    rotation,
    timeBase: { numerator: numerator!, denominator: denominator! },
    startTick,
    durationTicks,
    frameCount: stream.nb_frames,
    hasAudio: audioStreams.length > 0,
    range,
    referenceMode: allowGif,
  };
}

export function readFlaNativeVideoFrames(value: unknown, stream: ReturnType<typeof readFlaNativeVideoStream>) {
  const source = stream.range;
  const { numerator, denominator } = stream.timeBase;
  const streamEnd = stream.durationTicks !== undefined ? stream.startTick + stream.durationTicks : undefined;
  const tickFactor = BigInt(numerator) * 1000n;
  const origin = BigInt(stream.startTick);
  const point = (ms: number) => BigInt(ms) * BigInt(denominator);
  const position = (tick: number) => (BigInt(tick) - origin) * tickFactor;
  const endOf = (frame: z.infer<typeof FrameSchema>, previous?: z.infer<typeof FrameSchema>) => {
    const duration = frame.pkt_duration || (stream.referenceMode ? frame.duration : 0);
    if (duration) return frame.best_effort_timestamp + duration;
    if (streamEnd !== undefined && streamEnd > frame.best_effort_timestamp) return streamEnd;
    return frame.best_effort_timestamp + (previous ? Math.max(1, frame.best_effort_timestamp - previous.best_effort_timestamp)
      : Math.max(1, Math.round(denominator / (24 * numerator))));
  };
  const rawFrames = source ? z.object({ frames: z.array(FrameSchema).max(24_000) }).parse(value).frames
    : FramesSchema.parse(value).frames;
  const frames = source ? rawFrames.filter((frame, i) => {
    const t = position(frame.best_effort_timestamp);
    if (t >= point(source.endMs)) return false;
    // Samples with identical PTS are still inspectable in decode order when
    // inside the interval, but only the last equal-PTS sample can be held.
    if (t >= point(source.startMs)) return true;
    const next = rawFrames[i + 1]?.best_effort_timestamp ?? endOf(frame, rawFrames[i - 1]);
    return position(next) > point(source.startMs);
  }) : rawFrames;
  if (!frames.length || frames.length > FLA_NATIVE_VIDEO_MAX_FRAMES) throw new Error('参考选段为空或超过单段帧数上限。');
  if (!source && stream.frameCount !== undefined && frames.length !== stream.frameCount) {
    throw new Error('Decoded frame count differs from the embedded video stream.');
  }
  const presentationTicks = frames.map((frame) => frame.best_effort_timestamp);
  const lastFrame = frames.at(-1)!;
  const firstTick = presentationTicks[0]!;
  let endTick: number;
  let endTimingSource: 'frame-duration' | 'stream-duration' | 'previous-interval' | 'estimated-frame' | 'selection-end';
  const frameDuration = lastFrame.pkt_duration || (stream.referenceMode ? lastFrame.duration : 0) || 0;
  if (frameDuration > 0) {
    endTick = lastFrame.best_effort_timestamp + frameDuration;
    endTimingSource = 'frame-duration';
  } else if (streamEnd !== undefined && streamEnd > lastFrame.best_effort_timestamp) {
    endTick = streamEnd;
    endTimingSource = 'stream-duration';
  } else if (presentationTicks.length >= 2) {
    const lastDelta = presentationTicks.at(-1)! - presentationTicks.at(-2)!;
    endTick = lastFrame.best_effort_timestamp + Math.max(1, lastDelta);
    endTimingSource = 'previous-interval';
  } else {
    endTick = lastFrame.best_effort_timestamp + Math.max(1, Math.round(stream.timeBase.denominator / (24 * stream.timeBase.numerator)));
    endTimingSource = 'estimated-frame';
  }
  const pointTickCeil = (ms: number) => Number(origin + (point(ms) + tickFactor - 1n) / tickFactor);
  const nextFrame = source ? rawFrames[rawFrames.indexOf(lastFrame) + 1] : undefined;
  if (nextFrame && nextFrame.best_effort_timestamp > lastFrame.best_effort_timestamp) {
    endTick = nextFrame.best_effort_timestamp;
    endTimingSource = 'frame-duration';
  }
  if (source && position(endTick) > point(source.endMs)) {
    endTick = pointTickCeil(source.endMs);
    endTimingSource = 'selection-end';
  }
  const effectiveStartTick = source ? Math.max(firstTick, pointTickCeil(source.startMs)) : Math.min(stream.startTick, firstTick);
  const effectiveDurationTicks = endTick - (source ? effectiveStartTick : firstTick);
  const max = (left: bigint, right: bigint) => left > right ? left : right;
  const min = (left: bigint, right: bigint) => left < right ? left : right;
  const durationSeconds = source
    ? Number(min(point(source.endMs), position(endTick)) - max(point(source.startMs), position(firstTick))) / denominator / 1000
    : effectiveDurationTicks * numerator / denominator;
  if (!Number.isSafeInteger(effectiveStartTick) || !Number.isSafeInteger(endTick) || endTick <= lastFrame.best_effort_timestamp ||
      durationSeconds <= 0 || durationSeconds > MAX_SECONDS ||
      presentationTicks.some((tick, index) => index > 0 && tick < presentationTicks[index - 1]!)) {
    throw new Error('Embedded video has an invalid presentation timeline.');
  }
  const videoStartSeconds = (firstTick * stream.timeBase.numerator) / stream.timeBase.denominator;
  const audioStartOffsetMs =
    stream.audioStartSeconds !== undefined
      ? Math.round((stream.audioStartSeconds - videoStartSeconds) * 1_000)
      : 0;
  return {
    ...stream,
    startTick: effectiveStartTick,
    streamStartTick: stream.startTick,
    endTimingSource,
    referenceRange: source ? { ...source, seekSeconds: firstTick * numerator / denominator } : undefined,
    durationSeconds,
    durationTicks: effectiveDurationTicks,
    frameCount: frames.length,
    presentationTicks,
    endTick,
    ...(stream.hasAudio ? { audioStartOffsetMs } : {}),
  };
}

export type FlaNativeVideoProbe = ReturnType<typeof readFlaNativeVideoFrames>;

// The first picture may begin before the cut. Clip its hold, and keep only
// the last decoded picture at a repeated display timestamp.
export function videoFrameIntervals(clip: FlaNativeVideoProbe) {
  const { numerator, denominator } = clip.timeBase;
  const relativeMs = (tick: number) => (tick - clip.streamStartTick) * numerator * 1000 / denominator;
  const startMs = Math.max(clip.referenceRange?.startMs ?? 0, relativeMs(clip.presentationTicks[0]!));
  const endMs = Math.min(clip.referenceRange?.endMs ?? Infinity, relativeMs(clip.endTick));
  const frames = clip.presentationTicks.flatMap((tick, index) => {
    const start = Math.max(startMs, relativeMs(tick));
    const end = Math.min(endMs, relativeMs(clip.presentationTicks[index + 1] ?? clip.endTick));
    return end > start ? [{ index, startMs: start - startMs, durationMs: end - start }] : [];
  });
  return { frames, mediaRange: { startMs, endMs } };
}
