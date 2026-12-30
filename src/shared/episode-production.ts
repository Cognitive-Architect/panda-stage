import { z } from 'zod';
import { ProjectNameSchema } from './project-api';
import { DesktopLocalProjectPathSchema as file } from './structured-script-input';

const key = z.string().trim().min(1).max(128);
const profile = z.strictObject({ rate: z.int().min(-10).max(10), pitch: z.int().min(-50).max(50) });
const placement = z.strictObject({
  role: key, pose: key, expression: key.optional(), x: z.number().finite(), floor: z.number().finite(),
  height: z.number().positive(), overlay: key.optional(),
});
const shot = z.strictObject({
  id: key, title: key, text: z.string().trim().min(1).max(8000), speaker: key, thought: z.boolean().optional(),
  voice: profile, pauseMs: z.int().nonnegative(), background: key, actors: z.array(placement),
  image: key.optional(), prop: key.optional(), soundIn: key.optional(), soundOut: key.optional(),
  silence: z.boolean().optional(), camera: z.array(z.strictObject({
    at: z.number().min(0).max(1), zoom: z.number().min(1), x: z.number().finite(), y: z.number().finite(),
  })).min(1),
});
export const EpisodeSheetSchema = z.strictObject({
  version: z.literal(1), name: ProjectNameSchema, voice: key, faceLibraryPath: file,
  cast: z.array(z.strictObject({ role: key, name: key, sourcePath: file,
    extraFaceLibraryPath: file.optional(), poses: z.record(key, key) })).min(1),
  media: z.record(key, file), music: key.optional(), shots: z.array(shot).min(1),
});
export type EpisodeSheet = z.infer<typeof EpisodeSheetSchema>;
export const EpisodeProductionCommand = z.strictObject({
  name: z.literal('episode.produce'), sessionId: z.uuid(), operationId: z.uuid(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('submit'), parentDirectory: file, sheet: EpisodeSheetSchema }),
    z.strictObject({ kind: z.literal('status') }),
    z.strictObject({ kind: z.literal('openEditor') }),
  ]),
});
export type EpisodeProductionRequest = z.infer<typeof EpisodeProductionCommand>;
