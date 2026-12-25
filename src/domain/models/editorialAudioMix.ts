import { z } from 'zod';
import { IdSchema, NameSchema, RelativeProjectPathSchema } from './common';

const Time = z.number().int().nonnegative().safe();
const Gain = z.number().finite().min(0).max(2);
export const EditableAudioBusNameSchema = z.enum(['dialogue', 'music', 'effects', 'ambience', 'master']);
export const AudioGainPointSchema = z.strictObject({ timeMs: Time, gain: Gain });
export const MAX_AUDIO_GAIN_POINTS = 1536;
export const AudioGainEnvelopeSchema = z.array(AudioGainPointSchema).min(1).max(MAX_AUDIO_GAIN_POINTS)
  .refine(points => points.every((point, index) => index === 0 || point.timeMs > points[index - 1]!.timeMs));
export type AudioGainPoint = z.infer<typeof AudioGainPointSchema>;
export const EditorialBusSchema = z.strictObject({
  gain: Gain, mute: z.boolean().optional(), solo: z.boolean().optional(),
  keys: AudioGainEnvelopeSchema.optional(),
});
export const EditorialMixerClipSchema = z.strictObject({
  id: IdSchema, assetId: IdSchema, name: NameSchema,
  bus: z.enum(['music', 'effects', 'ambience']),
  startMs: Time, endMs: Time, offsetMs: Time, gain: Gain,
  otioTrackId: z.string().max(160).optional(),
  fadeInMs: Time.optional(), fadeOutMs: Time.optional(),
}).refine(clip => clip.endMs > clip.startMs && (clip.fadeInMs ?? 0) + (clip.fadeOutMs ?? 0) <= clip.endMs - clip.startMs,
  '跨镜头音频必须有长度，淡入与淡出不能超出区间。');
export const MutedNativeClipIdsSchema = z.array(IdSchema).max(4096)
  .refine(ids => new Set(ids).size === ids.length);
/** Output-clock gain multiplier for one particular effects occurrence. */
export const LocalSfxGainSchema = z.strictObject({
  clipId: IdSchema, assetId: IdSchema, assetPath: RelativeProjectPathSchema, assetSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  durationMs: Time.positive(), offsetMs: Time,
  playbackRate: z.number().finite().positive(), reverse: z.boolean(),
  sourceEndMs: Time.optional(),
  keys: AudioGainEnvelopeSchema,
}).refine(row => row.keys.length >= 3 && row.keys[0]!.gain === 1 &&
  row.keys.at(-1)!.gain === 1 && row.keys.at(-1)!.timeMs <= row.durationMs &&
  row.keys.every(key => key.gain <= 1), '局部音效需要平滑压低并恢复到原音量。');
export type LocalSfxGain = z.infer<typeof LocalSfxGainSchema>;
export const LocalSfxGainRequestSchema = z.strictObject({
  clipId: IdSchema, startMs: Time, endMs: Time, rampMs: Time.positive(), gain: z.number().finite().min(0).lt(1),
}).refine(row => row.endMs - row.startMs >= 2 * row.rampMs, '范围必须包含平滑压低及恢复。');
export type LocalSfxGainRequest = z.infer<typeof LocalSfxGainRequestSchema>;
export const EditorialAudioMixSchema = z.strictObject({
  // OTIO silence belongs to the native occurrences it described, not to
  // newly imported or deliberately duplicated music/effects tracks.
  localSfxGains: z.array(LocalSfxGainSchema).max(4096)
    .refine(rows => new Set(rows.map(row => row.clipId)).size === rows.length).optional(),
  mutedNativeClipIds: MutedNativeClipIdsSchema.optional(),
  buses: z.partialRecord(EditableAudioBusNameSchema, EditorialBusSchema).optional(),
  clips: z.array(EditorialMixerClipSchema).max(64).optional(),
  duck: z.strictObject({ enabled: z.boolean(), gain: z.number().finite().min(0).max(1),
    attackMs: Time.max(20_000), releaseMs: Time.max(20_000) }).optional(),
});
export type EditorialAudioMix = z.infer<typeof EditorialAudioMixSchema>;
export type EditorialAudioBus = z.infer<typeof EditableAudioBusNameSchema>;
