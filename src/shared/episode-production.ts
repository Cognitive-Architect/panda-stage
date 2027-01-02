import { z } from 'zod';
import { ActorFaceCalibrationProfileSchema } from '../domain/models/face-calibration';
import { EpisodeCompileMixedSheetSchema } from './episode-compile-sheet';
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
  spokenText: z.string().trim().min(1).max(8000).optional(),
  slotBudgetMs: z.int().positive().optional(), autoSpeedupDisabled: z.boolean().optional(), isPunchline: z.boolean().optional(),
  voice: profile, pauseMs: z.int().nonnegative(), background: key, actors: z.array(placement),
  image: key.optional(), prop: key.optional(), soundIn: key.optional(), soundOut: key.optional(),
  silence: z.boolean().optional(), camera: z.array(z.strictObject({
    at: z.number().min(0).max(1), zoom: z.number().min(1), x: z.number().finite(), y: z.number().finite(),
  })).min(1),
});
export const EpisodeSheetSchema = z.strictObject({
  version: z.literal(1), name: ProjectNameSchema, voice: key, faceLibraryPath: file,
  cast: z.array(z.strictObject({ role: key, name: key, sourcePath: file,
    referencePose: key.optional(),
    poseViews: z.record(key, z.enum(['front', 'profile', 'back', 'covered', 'mouth-covered'])).optional(),
    calibrationProfile: ActorFaceCalibrationProfileSchema.optional(),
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

// Main-only entry for the same native V2 creation sheet. Local sources are
// explicit preparation inputs; the renderer's V1/V2 preview contract is intact.
export const MAX_EPISODE_PREPARATION_ITEMS = 512;
const localKey = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const compileSubmission = z.strictObject({
  kind: z.literal('submit'), parentDirectory: file, name: ProjectNameSchema,
  sheet: EpisodeCompileMixedSheetSchema.refine(sheet => sheet.operation === 'create', 'New projects require a creation sheet.'),
  castSource: z.strictObject({ projectRoot: file, projectId: z.uuid(), sha256: z.hash('sha256') }).optional(),
  reusePreparationOperationId: z.uuid().optional(),
  media: z.record(localKey, file).refine(items => Object.keys(items).length <= MAX_EPISODE_PREPARATION_ITEMS),
  // An explicit local-only grant scoped to individual script lines.
  voiceBatch: z.strictObject({
    provider: z.literal('windows-sapi'), voice: key,
    lines: z.array(z.strictObject({
      ordinal: z.int().min(1).max(9999), speaker: key, text: z.string().trim().min(1).max(8000),
      spokenText: z.string().trim().min(1).max(8000).optional(), voice: profile,
    })).min(1).max(MAX_EPISODE_PREPARATION_ITEMS).refine(rows => new Set(rows.map(row => row.ordinal)).size === rows.length),
  }).optional(),
  recordings: z.record(z.string().regex(/^[1-9]\d{0,3}$/u), localKey).refine(items => Object.keys(items).length <= MAX_EPISODE_PREPARATION_ITEMS),
}).refine(({ media, recordings }) => Object.values(recordings).every(key => Object.hasOwn(media, key)),
  'All explicit recording bindings must refer to submitted media keys.');
export const EpisodeCompileCreateCommand = z.strictObject({
  name: z.literal('episode.compile'), mode: z.literal('create'), sessionId: z.uuid(), operationId: z.uuid(),
  action: z.discriminatedUnion('kind', [compileSubmission, z.strictObject({ kind: z.literal('status') }),
    z.strictObject({ kind: z.literal('cancel') })]),
});
export type EpisodeCompileCreateRequest = z.infer<typeof EpisodeCompileCreateCommand>;

// Only the authenticated socket may submit a reference to a complete staged
// action. The service itself continues to accept the original strict command.
export const EpisodeCompileCreateSocketCommand = EpisodeCompileCreateCommand.extend({
  action: z.discriminatedUnion('kind', [...EpisodeCompileCreateCommand.shape.action.options,
    z.strictObject({ kind: z.literal('submit-staged'), digest: z.hash('sha256') })]),
});
