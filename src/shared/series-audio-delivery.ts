import { z } from 'zod';
import { EditableAudioBusNameSchema } from '../domain/models/editorialAudioMix';

const Path = z.string().trim().min(1).max(4096);
export const SeriesAudioBusSchema = z.union([EditableAudioBusNameSchema.exclude(['master']), z.literal('mix')]);
export type SeriesAudioBus = z.infer<typeof SeriesAudioBusSchema>;
export const SERIES_AUDIO_BUS_LABELS: Record<SeriesAudioBus, string> = {
  dialogue: '对白', effects: '拟音', ambience: '环境', music: '音乐', mix: '完整混音',
};

export const SeriesAudioDeliveryActionSchema = z.strictObject({
  kind: z.literal('audio-stems'), mode: z.enum(['preview', 'submit']), batchId: z.uuid(),
  directory: Path, projectRoot: Path, projectId: z.uuid(), sequenceId: z.uuid(), selectedRange: z.boolean().optional(),
  expectedSourceSignature: z.string().regex(/^[0-9a-f]{64}$/u), expectedUpdatedAt: z.string().min(1).max(80),
  buses: z.array(SeriesAudioBusSchema).min(1).max(5).refine(rows => new Set(rows).size === rows.length),
  startPaused: z.boolean().optional(),
});

export const SeriesAudioSpecSchema = z.strictObject({
  bus: SeriesAudioBusSchema, originMs: z.number().int().nonnegative(), durationMs: z.number().int().positive(),
});
export const SeriesAudioFileSchema = SeriesAudioSpecSchema.extend({
  sampleRate: z.literal(48000), channels: z.literal(2), codec: z.literal('pcm_s16le'),
  silence: z.boolean(),
});
export type SeriesAudioFile = z.infer<typeof SeriesAudioFileSchema>;
