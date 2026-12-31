import { AssetReplacementInputFields } from './desktop-automation-asset-replacement-api';
import { OccurrenceKeyReworkInputSchema } from '../domain/models/occurrenceKeyRework';
import { ReceiptModeSchema } from './receipt-mode';
import { EnsembleRhythmSelectionSchema } from '../domain/models/ensembleRhythm';
import { ComicListenerEnsembleSchema, ComicListenerOccurrenceProjectionSchema, ComicListenerLocalReceiptSchema, ComicListenerTrialReceiptSchema } from '../domain/models/comicPerfCue';
import { ComicArtworkChoiceSchema } from '../domain/models/comicArtworkChoice';
import { RehearsalFollowMethodSchema } from '../domain/models/rehearsalFollowMethod';
import { AssemblyHandRepairOperationGuardSchema } from './series-assembly-api';
import { ArtworkCalibrationSchema } from '../domain/models/artworkRegistration';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import { EditorialReviewClueSchema, RehearsalAuditLocatorSchema, RehearsalContactSoundSchema } from './rehearsal-observation-audit';
import { RepairAttemptSchema, RehearsalRepairAttemptSchema, RehearsalRepairScopeSchema, RepairVerdictSchema } from './rehearsal-repair-api';
import { VoiceAuditionInputSchema, VoiceSampleSearchSchema } from '../domain/models/voiceAudition';
import { CastingAuditionInputSchema } from '../domain/models/castingAudition';
import { DirectorStyleCameraStart, DirectorStyleSoundStart, DirectorStyleGazeStart, DirectorStyleSceneStart, DirectorStyleGazeReceiptSchema, DirectorStyleReactionReceiptSchema, IntentRehearsalStart, IntentRehearsalNote, IntentRehearsalReveal } from './director-intent-rehearsal-api';
import { RehearsalObservationAuditSchema } from './rehearsal-observation-audit';
import { ReferencePhasePickSchema } from '../domain/models/referencePhase';
import { z } from 'zod';
import { PreviewAudioMimeTypeSchema } from './asset-preview-audio-api';
import { ShotSchema } from '../domain/models/shot';
import { AudioAssetSchema, ImageAssetSchema, VideoAssetSchema } from '../domain/models/asset';
import { AnimationInterpolationSchema, TransformAnimationPropertySchema } from '../domain/models/animationKeys';
import { ManualCameraPoseSchema } from '../domain/models/shotCamera';
import { MAX_OBSERVATION_SAMPLES, MAX_PROJECT_REHEARSAL_FRAMES, ExportObservationRegionSchema, ObservationOutputSchema, ObservationReachProbeSchema, ObservationSamplesSchema, ObservationSilhouetteProbeSchema, ObservationSilhouetteWindowSchema } from './desktop-frame-observation';

import { RehearsalSelectorSchema, ShotTakeSetSchema } from '../domain/models/shotTake';
export { RehearsalSelectorSchema };
export const ArtworkVersionSchema = z.strictObject({ id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) });
export const ShotArtworkVersionsSchema = z.strictObject({
  shotId: z.uuid(), before: ArtworkVersionSchema, after: ArtworkVersionSchema,
  sharedDefinition: z.literal(true).optional(),
});
export type ShotArtworkVersions = z.infer<typeof ShotArtworkVersionsSchema>;
export const ShotArtworkReturnInputSchema = z.strictObject({
  originalAssetId: z.uuid(), replacementAssetId: z.uuid(),
  calibration: ArtworkCalibrationSchema.optional(),
  comicChoice: ComicArtworkChoiceSchema.optional(),
});
const TimeMsSchema = z.number().int().nonnegative();
export const ComicChoiceHistorySchema = z.strictObject({
  setId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), choice: ComicArtworkChoiceSchema,
  dialogueDigest: z.hash('sha256'), fps: z.number().positive(), triggerMs: TimeMsSchema, restoreMs: TimeMsSchema,
  artwork: ShotArtworkVersionsSchema,
  variants: z.array(z.strictObject({ candidateId: z.uuid(), version: z.int().positive(), label: z.string().min(1).max(120),
    kind: z.enum(['original', 'replacement', 'no-gag', 'quiet']), deltaDigest: z.hash('sha256'),
    mutedEffects: z.array(z.uuid()).min(1).max(12).optional() })).min(3).max(4),
}).refine(row => row.artwork.shotId === row.shotId && row.triggerMs < row.restoreMs &&
  new Set(row.variants.map(v => v.candidateId)).size === row.variants.length &&
  new Set(row.variants.map(v => v.kind)).size === row.variants.length &&
  ['original', 'replacement', 'no-gag'].every(kind => row.variants.some(v => v.kind === kind)) &&
  row.variants.every(v => (v.kind === 'quiet') === Boolean(v.mutedEffects)), 'The comic comparison must identify exact distinct prepared variants.');
export type ComicChoiceHistory = z.infer<typeof ComicChoiceHistorySchema>;
const ComicChoiceConfirmedSchema = z.strictObject({
  candidateId: z.uuid(), candidateVersion: z.int().positive(), beforeRevision: z.int().nonnegative(),
  afterRevision: z.int().positive(), sessionId: z.uuid(), instanceId: z.int().nonnegative(),
}).refine(row => row.afterRevision > row.beforeRevision);

const EditorialCueLocation = z.strictObject({ sequenceId: z.uuid(), occurrenceId: z.uuid() });
export const RehearsalRequiredCueSchema = z.strictObject({
  kind: z.enum(['dialogue', 'sound', 'action']), shotId: z.uuid(), id: z.uuid(),
  location: EditorialCueLocation.optional(),
});
export type RehearsalRequiredCue = z.infer<typeof RehearsalRequiredCueSchema>;
// Presentation only. Names from the checked appearance are not source evidence.
export const RehearsalAdoptionTargetSchema = z.strictObject({
  shotName: z.string().min(1).max(120), occurrence: z.number().int().positive().optional(),
  takeName: z.string().min(1).max(120).optional(), cueName: z.string().min(1).max(48).optional(),
});
export type RehearsalAdoptionTarget = z.infer<typeof RehearsalAdoptionTargetSchema>;
const RehearsalRequiredCuesSchema = z.array(RehearsalRequiredCueSchema).min(1).max(8).refine(rows =>
  new Set(rows.map(row => [row.kind, row.shotId, row.id, row.location?.sequenceId, row.location?.occurrenceId].join('/'))).size === rows.length);
const RequiredAudioSource = z.strictObject({ id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) });
const RequiredAudioInterval = RequiredAudioSource.extend({
  clipId: z.uuid(), sourceStartMs: TimeMsSchema, sourceEndMs: TimeMsSchema,
}).refine(part => part.sourceEndMs > part.sourceStartMs);
const RequiredAudioPart = RequiredAudioSource.extend({
  clipId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema, sourceStartMs: TimeMsSchema,
}).refine(part => part.endMs > part.startMs);
export const RehearsalAdoptionProofSchema = z.array(z.strictObject({
  required: RehearsalRequiredCueSchema,
  startMs: TimeMsSchema, endMs: TimeMsSchema,
  appearance: EditorialCueLocation.extend({ takeId: z.uuid().optional() }).optional(),
  // Retain old metadata-only rows for reading; the live exact proof no
  // longer accepts them as evidence for which native interval was heard.
  audio: z.union([RequiredAudioInterval, RequiredAudioSource]).optional(),
  audioParts: z.array(RequiredAudioPart).min(2).max(3).optional(),
}).refine(row => {
  if (row.endMs <= row.startMs) return false;
  if (row.required.kind === 'action') return !row.audio && !row.audioParts;
  if (!row.audioParts) return !!row.audio;
  if (row.audio || row.required.kind !== 'dialogue' ||
      new Set(row.audioParts.map(part => part.clipId)).size !== row.audioParts.length) return false;
  let cursor = row.startMs;
  for (const [index, part] of row.audioParts.entries()) {
    if (index > 0 && row.audioParts[index - 1]!.endMs > part.startMs) return false;
    if (part.endMs <= cursor || cursor >= row.endMs) continue;
    if (part.startMs > cursor) return false;
    cursor = part.endMs;
  }
  return cursor >= row.endMs;
})).min(1).max(8);
type RehearsalAdoptionProof = z.infer<typeof RehearsalAdoptionProofSchema>;
const cueKey = (cue: RehearsalRequiredCue) => stableReceiptJson(cue);
// Explicit editorial notes only: none can satisfy or override a required cue.
export const RehearsalDeferredBeatSchema = z.strictObject({
  kind: z.enum(['decoration', 'secondary-sound']),
  shotId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema,
  location: EditorialCueLocation.optional(),
  label: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(240),
}).refine(beat => beat.endMs > beat.startMs);
export const RehearsalDeferredBeatsSchema = z.array(RehearsalDeferredBeatSchema).min(1).max(8).refine(rows =>
  new Set(rows.map(({ kind, shotId, startMs, endMs, location, label }) =>
    JSON.stringify([kind, shotId, startMs, endMs, location?.sequenceId, location?.occurrenceId, label]))).size === rows.length,
  'Deferred beats must identify distinct positions.');
export type RehearsalDeferredBeat = z.infer<typeof RehearsalDeferredBeatSchema>;
const RehearsalAdoptionGateSchema = z.strictObject({
  // Old confirmation records only contained successful proof. New ones can
  // retain what was requested even if no current result proves it yet.
  required: RehearsalRequiredCuesSchema.optional(),
  proof: RehearsalAdoptionProofSchema.optional(),
  deferred: RehearsalDeferredBeatsSchema.optional(),
}).refine(gate => !!(gate.required ?? gate.proof) &&
  (!gate.proof || new Set(gate.proof.map(row => cueKey(row.required))).size === gate.proof.length &&
    (!gate.required || gate.proof.every(row => gate.required?.some(cue => cueKey(cue) === cueKey(row.required))))));
type RehearsalAdoptionGate = z.infer<typeof RehearsalAdoptionGateSchema>;
export function retainedAdoptionRequirements(gate: RehearsalAdoptionGate | undefined) {
  return gate?.required ?? gate?.proof?.map(row => row.required);
}

/** A corrected location can be added without replacing any previously
 * valid pickup. Each retained location, time and reason stays intact. */
export function preservesDeferredBeats(next?: RehearsalDeferredBeat[], prior?: RehearsalDeferredBeat[]) {
  if (!prior?.length) return true;
  const entries = new Set(next?.map(stableReceiptJson));
  return prior.every(beat => entries.has(stableReceiptJson(beat)));
}

/** A blocked request may still prove some of its cues. Compare only those
 * from the earlier verified subset, and never erase them on a later failure. */
export function extendRehearsalAdoptionProof(gate: RehearsalAdoptionGate | undefined, verified?: RehearsalAdoptionProof) {
  const pending = new Map(gate?.proof?.map(row => [cueKey(row.required), row]));
  for (const row of verified ?? []) {
    const key = cueKey(row.required);
    const prior = pending.get(key);
    // Legacy confirmed drafts did not always store the occurrence. Require
    // a current live proof and compare every field the old format recorded.
    const comparison = prior && !gate?.required && !prior.appearance ? { ...row, appearance: undefined } : row;
    if (prior && stableReceiptJson(prior) !== stableReceiptJson(comparison)) return { conflict: true as const };
    pending.set(key, row);
  }
  return { conflict: false as const, proof: pending.size ? [...pending.values()] : undefined };
}

const RehearsalAdoptionSchema = z.strictObject({
  mode: z.enum(['check', 'produce']),
  deferred: RehearsalDeferredBeatsSchema.optional(),
  required: RehearsalRequiredCuesSchema,
});

export const MAX_GRID_CANDIDATES = 100;
const BatchRankWeight = z.number().min(0.01).max(100);
export const RehearsalBatchRankingSchema = z.strictObject({
  candidateIds: z.array(z.uuid()).min(1).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
  allPrepared: z.literal(true).optional(),
  maxNewMeasurements: z.int().min(0).max(MAX_GRID_CANDIDATES).optional(),
  // Explicit per-turn native measurement budget. A single native evaluation
  // is atomic; time is checked at the next safe candidate boundary.
  maxMeasurementMs: z.int().min(0).max(10_000).optional(),
  stopAtError: z.number().min(0).max(100_000).optional(),
  stopAfterNoImprovement: z.int().min(1).max(MAX_GRID_CANDIDATES - 1).optional(),
  observationNeighbors: z.literal(true).optional(),
  // A direction label alone cannot prove an actually different performance.
  diversity: z.strictObject({ minimumDistancePx: z.number().positive().max(100_000),
    minimumOffsetMs: z.number().positive().max(20_000).optional() }).optional(),
  geometry: z.strictObject({
    shotId: z.uuid(), layerId: z.uuid(), boneId: z.uuid().optional(), frameIndex: TimeMsSchema,
    target: z.strictObject({ x: z.number().min(-100_000).max(100_000), y: z.number().min(-100_000).max(100_000) }),
    scalePx: z.number().min(0.01).max(100_000), weight: BatchRankWeight,
  }),
  sound: RehearsalContactSoundSchema.extend({
    shotId: z.uuid(), scaleMs: z.number().min(0.01).max(20_000), weight: BatchRankWeight,
  }).optional(),
}).refine(row => Boolean(row.candidateIds) !== Boolean(row.allPrepared) &&
  (!row.diversity?.minimumOffsetMs || !!row.sound) &&
  (row.maxNewMeasurements === undefined && row.maxMeasurementMs === undefined && row.stopAtError === undefined || !!row.allPrepared) &&
  (row.stopAfterNoImprovement === undefined || !!row.allPrepared) &&
  (row.stopAtError === undefined && row.stopAfterNoImprovement === undefined || !row.diversity),
  'Measurement budgets require all prepared rows. Error-based stops cannot judge directional diversity.');
export type RehearsalBatchRanking = z.infer<typeof RehearsalBatchRankingSchema>;
const GridAxisFields = { label: z.string().trim().min(1).max(32), shotId: z.uuid() };
const gridValues = <T extends z.ZodType<number | string>>(value: T) => z.array(value).min(2).max(MAX_GRID_CANDIDATES)
  .refine(values => new Set(values).size === values.length, 'Use distinct values on each variation axis.');
const GridAxisSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...GridAxisFields, kind: z.literal('layer-root-key'), layerId: z.uuid(), timeMs: TimeMsSchema,
    property: TransformAnimationPropertySchema, values: gridValues(z.number().finite()) }),
  z.strictObject({ ...GridAxisFields, kind: z.literal('camera-zoom'), timeMs: TimeMsSchema,
    values: gridValues(ManualCameraPoseSchema.shape.zoom) }),
  z.strictObject({ ...GridAxisFields, kind: z.literal('audio-volume'), clipId: z.uuid(),
    values: gridValues(z.number().min(0).max(2)) }),
  z.strictObject({ ...GridAxisFields, kind: z.literal('artwork-source'), layerId: z.uuid(), originalAssetId: z.uuid(),
    sceneBackground: z.literal(true).optional(), values: gridValues(z.uuid()) }),
  z.strictObject({ ...GridAxisFields, kind: z.literal('casting-skin'), layerId: z.uuid(), characterId: z.uuid(), values: gridValues(z.uuid()) }),
  // Each value is an explicitly approved recipe identity, not a display name
  // or array position. A role-only recipe does not imply an action mapping.
  z.strictObject({ ...GridAxisFields, kind: z.literal('casting-role'), layerId: z.uuid(),
    values: gridValues(z.uuid()), choices: z.array(z.strictObject({
      id: z.uuid(), characterId: z.uuid(),
      action: z.strictObject({ actionId: z.uuid(), startMs: TimeMsSchema, endMs: TimeMsSchema })
        .refine(row => row.startMs < row.endMs).optional(),
    })).min(2).max(MAX_GRID_CANDIDATES) }).refine(axis =>
      new Set(axis.choices.map(row => row.id)).size === axis.choices.length &&
      axis.choices.length === axis.values.length && axis.values.every(id => axis.choices.some(row => row.id === id))),

]);
export const RehearsalBatchGridSchema = z.strictObject({
  version: z.literal(1), labelPrefix: z.string().trim().min(1).max(110),
  axes: z.array(GridAxisSchema).min(1).max(4),
  sampling: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('uniform'), count: z.int().min(1).max(MAX_GRID_CANDIDATES) }),
    z.strictObject({ kind: z.literal('random'), count: z.int().min(1).max(MAX_GRID_CANDIDATES), seed: z.int().min(0).max(0xffffffff) }),
    z.strictObject({ kind: z.literal('focus'), count: z.int().min(1).max(MAX_GRID_CANDIDATES),
      seed: z.int().min(0).max(0xffffffff), focusRow: z.int().min(1).max(MAX_GRID_CANDIDATES) }),
  ]).optional(),
}).refine(({ axes, sampling }) => {
  const count = axes.reduce((product, axis) => product * axis.values.length, 1);
  return !sampling || sampling.count <= count && (sampling.kind !== 'focus' || sampling.focusRow <= count);
}, 'The sample and focus must belong to the declared grid.').refine(({ axes }) => axes.reduce((count, axis) => count * axis.values.length, 1) <= MAX_GRID_CANDIDATES,
  'A variation grid can produce up to 100 candidates.')
  .refine(({ axes }) => new Set(axes.map(axis => axis.label)).size === axes.length &&
    new Set(axes.map(axis => {
      switch (axis.kind) {
        case 'layer-root-key': return JSON.stringify([axis.kind, axis.shotId, axis.layerId, axis.timeMs, axis.property]);
        case 'camera-zoom': return JSON.stringify([axis.kind, axis.shotId, axis.timeMs]);
        case 'audio-volume': return JSON.stringify([axis.kind, axis.shotId, axis.clipId]);
        case 'artwork-source': return JSON.stringify([axis.kind, axis.shotId, axis.layerId]);
        case 'casting-skin':
        case 'casting-role': return JSON.stringify(['casting-target', axis.shotId, axis.layerId]);
      }
    })).size === axes.length, 'Choose a unique label and native target for each axis.');
const ALLOWED_ROOT_FIELDS = new Set(['shots', 'characters', 'voiceProfiles', 'sharedScenes', 'subtitleStyles']);
export const RehearsalChangeSchema = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(1).max(32),
  before: z.json().optional(),
  after: z.json().optional(),
  semantics: z.strictObject({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
  retimeBundle: z.uuid().optional(),
  sources: z.array(z.strictObject({ label: z.string().trim().min(1).max(120).optional(), candidateId: z.uuid(), candidateVersion: z.number().int().positive(),
    path: z.array(RehearsalSelectorSchema).min(1).max(32) })).min(1).max(32).optional(),
}).refine(change => {
  const [root, target] = change.path;
  if (!root || !('field' in root) || !ALLOWED_ROOT_FIELDS.has(root.field)) return false;
  if (change.path.length === 1) return root.field !== 'shots' &&
    (change.before === undefined || Array.isArray(change.before)) &&
    (change.after === undefined || Array.isArray(change.after)) &&
    (Array.isArray(change.before) || Array.isArray(change.after));
  if (root.field === 'shots' && (!target || !('id' in target) || change.path.length < 3)) return false;
  return change.path.every((part, index) => {
    if (!('track' in part)) return true;
    const owner = change.path[index - 1];
    return owner && 'field' in owner && owner.field === 'tracks';
  });
}, 'The receipt must target an existing Shot or authorized shared definition.');
// Historical evidence only until Main independently verifies the saved
// Project and managed media bytes. A checkpoint is native preparation, not
// authorization to dispatch an old visual/audio observation.
export const BatchScreeningCheckpointSchema = z.strictObject({
  version: z.literal(1), goal: z.string().min(1).max(240),
  lockedPaths: z.array(z.array(RehearsalSelectorSchema).min(3).max(32)).max(32).optional(),
  rows: z.array(z.strictObject({
    id: z.uuid(), attempts: z.int().nonnegative(),
    status: z.enum(['pending', 'ready', 'failed', 'released']), error: z.string().max(240).optional(),
    candidate: z.strictObject({
      version: z.int().positive(), changes: z.array(RehearsalChangeSchema),
      followingPaths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)),
      artwork: z.array(z.strictObject({ layerId: z.uuid(), version: ShotArtworkVersionsSchema })).max(128),
    }).optional(),
  }).refine(row => (row.status === 'ready') === !!row.candidate)).min(1).max(MAX_GRID_CANDIDATES)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
});
export type BatchScreeningCheckpoint = z.infer<typeof BatchScreeningCheckpointSchema>;
const ScreeningPoint = z.strictObject({ x: z.number(), y: z.number() });
const ScreeningRow = z.strictObject({ id: z.uuid(), status: z.enum(['scored', 'insufficient-evidence', 'not-measured-budget', 'candidate-unavailable', 'unchanged', 'duplicate']),
  version: z.int().positive().optional(), duplicateOf: z.uuid().optional(), error: z.number().nonnegative().optional(),
  geometry: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('checked'), point: ScreeningPoint, distancePx: z.number().nonnegative() }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]).optional(),
  sound: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('checked'), frame: TimeMsSchema, cueTimeMs: TimeMsSchema, actualOffsetMs: z.number(), errorMs: z.number().nonnegative() }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]).optional(),
});
export const RetainedBatchScreeningSchema = z.strictObject({
  receiptId: z.uuid(), projectId: z.uuid(), setId: z.uuid(), sourceRevision: TimeMsSchema, baseline: z.hash('sha256'),
  requestDigest: z.hash('sha256'), ranking: RehearsalBatchRankingSchema,
  mediaDigest: z.hash('sha256').optional(),
  // A locally replaced grid has proof only for the declared shots.
  replacedArtwork: z.literal(true).optional(),
  // Only clean saved projects may acquire a restart checkpoint.
  generation: z.int().positive().optional(),
  checkpoint: BatchScreeningCheckpointSchema.optional(),
  checkpointSession: z.strictObject({ sessionId: z.uuid(), instanceId: z.int().positive(), appVersion: z.string() }).optional(),
  selection: z.strictObject({ limit: z.int().min(1).max(5).optional(),
    preferredDirections: z.array(z.string()).max(5).optional() }).optional(),
  grid: RehearsalBatchGridSchema, shotIds: z.array(z.uuid()).min(1).max(32),
  rows: z.array(ScreeningRow).max(MAX_GRID_CANDIDATES),
  measurement: z.object({ maxNewMeasurements: z.int().nonnegative(), newMeasurements: z.int().nonnegative(),
    reusedMeasurements: z.int().nonnegative(), remainingIds: z.array(z.uuid()).max(MAX_GRID_CANDIDATES),
    status: z.enum(['paused-budget', 'eligible-complete']), provisional: z.boolean(),
    stopReason: z.enum(['measurement-count', 'measurement-time', 'sufficient-benefit', 'no-improvement']).optional(),
    elapsedMeasurementMs: z.number().nonnegative().optional() }),
  preparation: z.object({ readyIds: z.array(z.uuid()).max(MAX_GRID_CANDIDATES), failedIds: z.array(z.uuid()).max(MAX_GRID_CANDIDATES),
    pendingIds: z.array(z.uuid()).max(MAX_GRID_CANDIDATES), releasedIds: z.array(z.uuid()).max(MAX_GRID_CANDIDATES) }),
  recommendedIds: z.array(z.uuid()).max(5),
});
export type RetainedBatchScreening = z.infer<typeof RetainedBatchScreeningSchema>;
export const MAX_REHEARSAL_DRAFT_BYTES = 256 * 1024;
const RehearsalDraftIdSchema = z.uuid().transform(value => value.toLowerCase());
const DraftSourceSchema = z.strictObject({ candidateId: z.uuid(), candidateVersion: z.number().int().positive() });
const DraftShotIdsSchema = z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length);
export const RehearsalPendingAdoptionSchema = z.strictObject({
  projectId: z.uuid(), source: DraftSourceSchema, shotIds: DraftShotIdsSchema, adoptionGate: RehearsalAdoptionGateSchema,
});
export type RehearsalPendingAdoption = z.infer<typeof RehearsalPendingAdoptionSchema>;
const ReturnReviewSchema = z.strictObject({ candidateTakeId: z.uuid(), reason: z.string().trim().min(1).max(240) });
export const RehearsalDraftSchema = z.strictObject({
  version: z.literal(1), id: RehearsalDraftIdSchema, projectId: z.uuid(), projectSchemaVersion: z.number().int().positive(),
  source: DraftSourceSchema,
  retainedForConfirmation: z.literal(true).optional(),
  assemblyHandRepair: AssemblyHandRepairOperationGuardSchema.optional(),
  historicalConflict: z.literal(true).optional(),
  occurrenceKeyArchive: z.strictObject({ input: OccurrenceKeyReworkInputSchema,
    baselineRevision: TimeMsSchema, decision: z.enum(['proposed', 'conflict', 'accepted', 'returned']),
    returnReview: ReturnReviewSchema.extend({
      layerName: z.string().trim().min(1).max(200), originalValue: z.number().finite(),
      takeId: z.uuid().optional(), takeName: z.string().trim().min(1).max(200).optional(),
      sample: z.strictObject({ frame: TimeMsSchema, timeMs: TimeMsSchema, sourceTimeMs: TimeMsSchema }),
    }).optional(),
    conflict: z.string().max(500).optional(), takeId: z.uuid().optional(), acceptedRevision: TimeMsSchema.optional(),
    selectionItems: z.array(z.strictObject({ kind: z.enum(['motion','expression']), layerId: z.uuid(), eventId: z.uuid().optional(),
      startMs: TimeMsSchema, endMs: TimeMsSchema, status: z.enum(['ready','conflict','unchanged']), reason: z.string().max(500).optional(),
    })).max(8).optional(),
  }).optional(),
  occurrenceKeyComparison: z.strictObject({
    baselineDigest: z.string().regex(/^[a-f0-9]{64}$/u), candidateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    baselineTakeId: z.uuid().optional(), baselineTakeSet: ShotTakeSetSchema.optional(),
    candidateTakeId: z.uuid(), candidateTakeSet: ShotTakeSetSchema,
  }).optional(),
  adoptionGate: RehearsalAdoptionGateSchema.optional(),
  liveComicCue: z.literal(true).optional(),
  comicListenerTrial: ComicListenerTrialReceiptSchema.optional(),
  comicListenerEnsemble: ComicListenerEnsembleSchema.optional(),
  comicListenerOccurrence: ComicListenerOccurrenceProjectionSchema.optional(),
  comicListenerLocal: ComicListenerLocalReceiptSchema.optional(),
  comicChoiceHistory: ComicChoiceHistorySchema.optional(),
  comicLiveArtwork: z.array(ArtworkVersionSchema).min(1).max(32).refine(rows => new Set(rows.map(row => row.id)).size === rows.length).optional(),
  comicChoiceConfirmed: ComicChoiceConfirmedSchema.optional(),
  repairReadOnly: z.literal(true).optional(),
  styleReaction: DirectorStyleReactionReceiptSchema.optional(),
  styleGaze: DirectorStyleGazeReceiptSchema.optional(),
  goal: z.string().trim().min(1).max(240), label: z.string().trim().min(1).max(120),
  shotIds: DraftShotIdsSchema,
  allowSharedDefinitions: z.boolean().optional(),
  allowSharedScenes: z.boolean().optional(),
  changes: z.array(RehearsalChangeSchema).min(1).max(512),
  followingPaths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)).max(512).optional(),
  retimeBaseline: z.array(z.strictObject({ shotId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/u) })).min(1).max(32).optional(),
  framingBaseline: z.array(z.strictObject({ shotId: z.uuid(), camera: z.string().regex(/^[a-f0-9]{64}$/u),
    face: z.string().regex(/^[a-f0-9]{64}$/u) })).min(1).max(32).optional(),
  baselineShots: z.array(ShotSchema).min(1).max(32).optional(),
  images: z.array(ImageAssetSchema).max(128).optional(),
  audio: z.array(AudioAssetSchema.extend({ mimeType: PreviewAudioMimeTypeSchema })).max(128).optional(),
  missingAudioIds: z.array(z.uuid()).max(128).optional(),
  videos: z.array(VideoAssetSchema).max(128).optional(),
  missingVideoIds: z.array(z.uuid()).max(128).optional(),
  imageLayerSources: z.array(z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), assetId: z.uuid() })).max(128).optional(),
  missingImageIds: z.array(z.uuid()).max(128).optional(),
  artworkVersions: z.array(ShotArtworkVersionsSchema).min(1).max(128).optional(),
  explicitBatchArtwork: z.literal(true).optional(),
  imageManifestTruncated: z.literal(true).optional(),
  omittedImageCount: z.int().nonnegative().optional(),
  unfrozenMedia: z.array(z.strictObject({ id: z.uuid(), kind: z.enum(['audio', 'video']), name: z.string().max(240) })).max(128).optional(),
  unfrozenMediaCount: z.int().nonnegative().optional(),
}).refine(draft => !draft.comicListenerTrial || (draft.liveComicCue && draft.retainedForConfirmation &&
  draft.shotIds.length === 1 && draft.shotIds[0] === draft.comicListenerTrial.authorization.shotId && draft.comicListenerTrial.mode !== 'original'),
'A listener comparison receipt belongs to the exact native confirmation candidate.')
.refine(draft => !draft.comicListenerEnsemble || (draft.liveComicCue && draft.retainedForConfirmation &&
  draft.shotIds.length === 1 && !draft.comicListenerTrial),
'A listener ensemble receipt belongs to the exact native confirmation candidate.')
.refine(draft => !draft.comicListenerOccurrence || (draft.liveComicCue && draft.retainedForConfirmation &&
  draft.comicListenerEnsemble?.scope.privateOccurrence && draft.comicListenerOccurrence.scope.sequenceId === draft.comicListenerEnsemble.scope.sequenceId &&
  draft.comicListenerOccurrence.scope.occurrenceId === draft.comicListenerEnsemble.scope.occurrenceId &&
  draft.comicListenerOccurrence.scope.takeId === draft.comicListenerEnsemble.scope.takeId &&
  draft.comicListenerOccurrence.scope.sourceFps === draft.comicListenerEnsemble.scope.sourceFps),
'An occurrence receipt must match the exact reviewed private ensemble.')
.refine(draft => !draft.comicListenerLocal || (draft.comicListenerEnsemble?.members.filter(member => member.channel !== 'none').length === 1 &&
  draft.comicListenerEnsemble.members.some(member => member.channel === draft.comicListenerLocal!.channel &&
    member.listenerLayerId === draft.comicListenerLocal!.listenerLayerId)),
'A local listener receipt belongs only to the corresponding independently rehearsed member.')
.refine(draft => !draft.comicLiveArtwork || (draft.liveComicCue && draft.retainedForConfirmation),
'A live comic artwork guard belongs only to the native confirmation path.')
.refine(draft => !draft.comicChoiceHistory || (draft.liveComicCue && draft.retainedForConfirmation &&
  draft.shotIds.length === 1 && draft.shotIds[0] === draft.comicChoiceHistory.shotId &&
  draft.comicChoiceHistory.variants.some(row => row.candidateId === draft.source.candidateId && row.version === draft.source.candidateVersion && row.kind !== 'original')),
'Comic history must describe the retained native confirmation candidate.')
.refine(draft => {
  const history = draft.comicChoiceHistory;
  if (!history) return true;
  const selected = history.variants.find(row => row.candidateId === draft.source.candidateId);
  const same = (left: z.infer<typeof ArtworkVersionSchema>, right: z.infer<typeof ArtworkVersionSchema>) =>
    left.id === right.id && left.sha256 === right.sha256;
  return selected?.kind === 'replacement' ? Boolean(draft.artworkVersions?.some(version =>
    version.shotId === history.shotId && same(version.before, history.artwork.before) && same(version.after, history.artwork.after)))
    : Boolean(draft.comicLiveArtwork?.some(version => same(version, history.artwork.before)));
}, 'Comic history must retain the independent exact live source guard.')
.refine(draft => !draft.comicChoiceConfirmed || (draft.comicChoiceHistory &&
  draft.comicChoiceConfirmed.candidateId === draft.source.candidateId && draft.comicChoiceConfirmed.candidateVersion === draft.source.candidateVersion),
'Comic acceptance can only belong to this exact retained candidate.')
.refine(draft => {
  const sound = draft.styleReaction, gaze = draft.styleGaze;
  if (!sound && !gaze) return true;
  if (!draft.repairReadOnly || !draft.retainedForConfirmation || draft.shotIds.length !== 1 ||
      sound && sound.shotId !== draft.shotIds[0] || gaze && gaze.shotId !== draft.shotIds[0] ||
      sound && gaze && (sound.segment.startMs !== gaze.segment.startMs || sound.segment.endMs !== gaze.segment.endMs ||
        sound.inheritedStyleId !== gaze.inheritedStyleId || sound.inheritedReactionMs !== gaze.inheritedReactionMs)) return false;
  return draft.changes.every(change => {
    const collection = change.path[2], item = change.path[3], motion = change.path[4];
    if (!collection || !('field' in collection) || !item || !('id' in item)) return false;
    return sound && collection.field === 'audioClips' && item.id === sound.clipId ||
      gaze && collection.field === 'layers' && item.id === gaze.layerId && !!motion && 'field' in motion && motion.field === 'shotMotion';
  });
}, 'Style evidence is only for the chosen native clip or layer motion, in one shared segment.')
.refine(draft => !draft.adoptionGate || [
  ...draft.adoptionGate.required?.map(row => row.shotId) ?? [], ...draft.adoptionGate.proof?.map(row => row.required.shotId) ?? [],
  ...draft.adoptionGate.deferred?.map(row => row.shotId) ?? [],
].every(shotId => draft.shotIds.includes(shotId)), 'Adoption requirements must match the retained Shot scope.')
.refine(draft => draft.changes.every(change => {
  const [root, target] = change.path;
  if (!root || !('field' in root)) return false;
  if (root.field !== 'shots') return draft.allowSharedDefinitions === true;
  return Boolean(target && 'id' in target && draft.shotIds.includes(target.id));
}), 'Draft changes must match the declared Shot scope.').refine(
  draft => !draft.retimeBaseline?.some(row => !draft.shotIds.includes(row.shotId)), 'Retime baselines must match the declared Shot scope.'
).refine(draft => !draft.framingBaseline ||
  (new Set(draft.framingBaseline.map(row => row.shotId)).size === draft.shotIds.length &&
    draft.framingBaseline.length === draft.shotIds.length &&
    draft.framingBaseline.every(row => draft.shotIds.includes(row.shotId))), 'Framing baselines must match the declared Shot scope.'
).refine(draft => !draft.followingPaths?.some(path =>
  !draft.changes.some(change => JSON.stringify(change.path) === JSON.stringify(path))), 'Followed paths must be actual draft changes.'
).refine(draft => !draft.baselineShots ||
  (new Set(draft.baselineShots.map(shot => shot.id)).size === draft.shotIds.length &&
    draft.baselineShots.every(shot => draft.shotIds.includes(shot.id))), 'Retained baseline Shots must match the declared scope.'
).refine(draft => !draft.occurrenceKeyArchive || draft.historicalConflict === true &&
  draft.shotIds.length === 1 && draft.shotIds[0] === draft.occurrenceKeyArchive.input.shotId &&
  draft.projectId === draft.occurrenceKeyArchive.input.projectId &&
  !draft.allowSharedScenes && !draft.allowSharedDefinitions &&
  (draft.occurrenceKeyArchive.decision === 'returned'
    ? draft.occurrenceKeyArchive.input.property === 'transform.offsetX' && !draft.occurrenceKeyArchive.conflict &&
      Boolean(draft.occurrenceKeyArchive.returnReview) &&
      (!draft.occurrenceKeyComparison || draft.occurrenceKeyArchive.returnReview?.candidateTakeId === draft.occurrenceKeyComparison.candidateTakeId)
    : !draft.occurrenceKeyArchive.returnReview) &&
  (draft.occurrenceKeyArchive.decision === 'accepted' ? Boolean(draft.occurrenceKeyArchive.takeId && draft.occurrenceKeyArchive.acceptedRevision !== undefined)
    : !draft.occurrenceKeyArchive.takeId && draft.occurrenceKeyArchive.acceptedRevision === undefined),
  'Occurrence archives describe facts, never authorize source changes.'
).refine(draft => !draft.occurrenceKeyComparison || Boolean(draft.occurrenceKeyArchive &&
  draft.occurrenceKeyArchive.decision !== 'conflict' &&
  draft.occurrenceKeyComparison.candidateTakeSet.shotId === draft.shotIds[0] &&
  (!draft.occurrenceKeyComparison.baselineTakeSet || draft.occurrenceKeyComparison.baselineTakeSet.shotId === draft.shotIds[0]) &&
  draft.occurrenceKeyComparison.candidateTakeSet.takes.some(take => take.id === draft.occurrenceKeyComparison!.candidateTakeId) &&
  (!draft.occurrenceKeyComparison.baselineTakeId || draft.occurrenceKeyComparison.baselineTakeSet?.takes.some(take => take.id === draft.occurrenceKeyComparison!.baselineTakeId)) &&
  (draft.occurrenceKeyArchive.decision !== 'accepted' || draft.occurrenceKeyArchive.takeId === draft.occurrenceKeyComparison.candidateTakeId)),
  'Playback comparison belongs to the exact historical occurrence and take.'
).refine(draft => !draft.historicalConflict || Boolean(draft.baselineShots), 'A read-only conflict draft must retain its original Shots.'
).refine(draft => !draft.imageLayerSources?.some(source =>
  !draft.shotIds.includes(source.shotId) || ![...draft.images ?? [], ...draft.videos ?? []].some(image => image.id === source.assetId)),
'Retained layer sources must reference the scoped image manifest.');
export type RehearsalDraft = z.infer<typeof RehearsalDraftSchema>;

export function retainedRehearsalCoverage(draft: RehearsalDraft) {
  return {
    missingAudioIds: draft.missingAudioIds ?? [],
    missingVideoIds: draft.missingVideoIds ?? [],
    pinnedVideoCount: (draft.videos?.length ?? 0) - (draft.missingVideoIds?.length ?? 0),
    pinnedAudioCount: (draft.audio?.length ?? 0) - (draft.missingAudioIds?.length ?? 0),
    missingImageIds: draft.missingImageIds ?? [],
    mediaScopeIncomplete: draft.imageManifestTruncated === true,
    omittedImageCount: draft.omittedImageCount ?? 0,
    unfrozenMedia: draft.unfrozenMedia ?? [],
    unfrozenMediaCount: draft.unfrozenMediaCount ?? 0,
    fullScopedBaseline: Boolean(draft.baselineShots),
    ...(draft.historicalConflict ? { historicalConflict: true } : {}),
  };
}

const RehearsalRetimeSchema = z.strictObject({
  offsetMs: z.number().int().min(-600_000).max(600_000).optional(),
  scale: z.number().finite().min(0.1).max(10).optional(),
  anchorMs: TimeMsSchema.optional(),
  transitionEasing: AnimationInterpolationSchema.optional(),
}).refine(v => v.offsetMs !== undefined || v.scale !== undefined || v.transitionEasing !== undefined, 'Provide a retime or transition setting.');

const RehearsalPickScopeSchema = z.strictObject({
  shotIds: z.array(z.uuid()).min(1).max(32).optional(),
  layerIds: z.array(z.uuid()).min(1).max(32).optional(),
  collections: z.array(z.enum(['layers', 'timelineEvents', 'camera', 'audioClips', 'dialogues', 'dialogueAnchors'])).min(1).max(6).optional(),
  timeRange: z.strictObject({ startMs: TimeMsSchema, endMs: TimeMsSchema }).refine(r => r.startMs < r.endMs, 'timeRange startMs must be < endMs.').optional(),
}).refine(s => Boolean(s.shotIds || s.layerIds || s.collections || s.timeRange), 'Provide at least one scope selector.');

const pick = z.strictObject({
  candidateId: z.uuid(),
  paths: z.array(z.array(RehearsalSelectorSchema).min(1).max(32)).min(1).max(256).optional(),
  scope: RehearsalPickScopeSchema.optional(),
  retime: RehearsalRetimeSchema.optional(),
}).refine(item => Boolean(item.paths) !== Boolean(item.scope), 'Choose exactly one of paths and scope.');

const conflictResolution = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(2).max(32),
  winnerCandidateId: z.uuid(),
});

const scope = { session: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() }) };
export const RetainedRehearsalImageRequestSchema = z.strictObject({ ...scope,
  revision: z.int().nonnegative(), draftId: z.uuid(),
  assetId: z.union([z.uuid(), z.string().regex(/^[0-9a-f-]{36}#frame:\d+$/iu)]), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type RetainedRehearsalImageRequest = z.infer<typeof RetainedRehearsalImageRequestSchema>;
export type RetainedRehearsalPreview = Omit<RetainedRehearsalImageRequest, 'assetId' | 'sha256'> & {
  imageIds: ReadonlySet<string>;
  videoIds: ReadonlySet<string>;
  historicalAudioIds: ReadonlySet<string>;
  liveAudioIds: ReadonlySet<string>;
  unlistedImagesUnavailable: boolean;
  historicalAudioUnavailable: boolean;
  historicalVideoUnavailable: boolean;
};

const FollowTargetSchema = z.strictObject({
  layerId: z.uuid(), boneId: z.uuid().optional(),
  offsetX: z.number().finite().optional(), offsetY: z.number().finite().optional(),
});
const FollowTracksSchema = z.array(z.strictObject({
  candidateId: z.uuid(),
  frames: z.array(z.strictObject({
    frameIndex: z.int().nonnegative(),
    points: z.array(z.strictObject({ x: z.number().finite(), y: z.number().finite() })).min(1).max(4),
  })).max(24),
})).max(5);
export { RehearsalFollowMethodSchema, type RehearsalFollowMethod } from '../domain/models/rehearsalFollowMethod';

export const ScreeningObservationBudgetSchema = z.strictObject({
  receiptId: z.uuid(), imageLimit: z.int().min(1).max(120), timeLimitMs: z.int().min(1).max(600_000),
});
export const ScreeningObservationEvidenceSchema = z.strictObject({
  elapsedMs: z.number().nonnegative(), status: z.enum(['completed', 'partial', 'failed', 'cancelled']), candidates: z.array(z.strictObject({
    id: z.uuid(), version: z.int().positive(),
    frames: z.array(z.strictObject({ timeMs: z.number().nonnegative(), sha256: z.hash('sha256') })).max(24),
    sound: z.strictObject({ status: z.literal('retained-not-listened'), sha256: z.hash('sha256'), durationMs: z.number().positive() }).optional(),
  })).max(5),
});
export type ScreeningObservationEvidence = z.infer<typeof ScreeningObservationEvidenceSchema>;
// Main-only terminal proof; never accepted as a client-provided observation.
export type ScreeningObservationTerminalProof = ScreeningObservationEvidence | { cancelledBeforeStart: true };
export const ScreeningObservationJournalSchema = z.strictObject({
  setId: z.uuid(), projectId: z.uuid(), baseline: z.hash('sha256'), mediaDigest: z.hash('sha256'),
  imageLimit: z.int().min(1).max(120), timeLimitMs: z.int().positive(),
  // Old captured bytes remain a historical receipt and still consume the
  // original budget, even after a verified new artwork replaces their row.
  invalidatedCandidateIds: z.array(z.uuid()).max(600).refine(ids => new Set(ids).size === ids.length).optional(),
  // The exact prepared successor is part of the same durable epoch boundary.
  // Its receiptId still references the immutable original shortlist receipt;
  // it is only a recovery checkpoint, never a new observation authorization.
  epochCheckpoint: RetainedBatchScreeningSchema.optional(),
  // Bounded prior epoch for exact saved-source recovery if the user never
  // saved the replacement. It cannot be reactivated after a new receipt.
  epochPredecessor: z.strictObject({
    screening: RetainedBatchScreeningSchema,
    ledgerDigest: z.hash('sha256'),
    invalidatedCandidateIds: z.array(z.uuid()).max(600).optional(),
  }).optional(),
  jobs: z.array(z.strictObject({
    jobId: z.uuid(), receiptId: z.uuid(), shotId: z.uuid(), pictures: z.int().positive(),
    frameIndexes: z.array(z.int().nonnegative()).min(1).max(24), continuous: z.boolean(),
    observationScope: z.hash('sha256').optional(),
    candidateVersions: z.array(z.strictObject({ id: z.uuid(), version: z.int().positive() })).min(1).max(5),
    sessionId: z.uuid(), instanceId: z.int().nonnegative(), revision: z.int().nonnegative(),
    evidence: ScreeningObservationEvidenceSchema.optional(),
    rejectedBeforeAdmission: z.literal(true).optional(),
    cancelledBeforeStart: z.literal(true).optional(),
  }).refine(job => !job.cancelledBeforeStart || (!job.rejectedBeforeAdmission && !job.evidence))).max(120),
});
export type ScreeningObservationJournal = z.infer<typeof ScreeningObservationJournalSchema>;
/** Both exact terminal facts prove no capture started, but their histories differ. */
export function screeningObservationUnstarted(job: Pick<ScreeningObservationJournal['jobs'][number], 'rejectedBeforeAdmission' | 'cancelledBeforeStart'>): boolean {
  return !!(job.rejectedBeforeAdmission || job.cancelledBeforeStart);
}


const ObserveRehearsalActionSchema = z.strictObject({
  kind: z.literal('observe'), setId: z.uuid(), shotId: z.uuid(), jobId: z.uuid(), expectedRevision: z.int().nonnegative(),
  screening: ScreeningObservationBudgetSchema.optional(),
  candidateIds: z.array(z.uuid()).min(1).max(5).refine(ids => new Set(ids).size === ids.length),
  candidateVersions: z.array(z.strictObject({ id: z.uuid(), version: z.int().positive() })).min(1).max(5).optional(),
  samples: ObservationSamplesSchema.optional(),
  continuous: z.strictObject({
    projectTimeline: z.literal(true).optional(),
    editorialSequenceId: z.uuid().optional(),
    editorialOccurrenceId: z.uuid().optional(),
    editorialReview: EditorialReviewClueSchema.optional(),
    startFrame: z.int().nonnegative(), endFrame: z.int().nonnegative(), retryOf: z.uuid().optional(), reuseOf: z.uuid().optional(),
    reuseUnchangedShot: z.literal(true).optional(),
    flatMotionReuse: z.strictObject({ candidateId: z.uuid(), sourceCandidateId: z.uuid().optional() }).optional(),
    priorityFrames: z.array(z.int().nonnegative()).min(1).max(4).optional(),
    previewInitialPlayback: z.union([z.boolean(), z.literal('target')]).optional(),
    beatAnchor: z.strictObject({ cueId: z.uuid(), clipId: z.uuid(), tailMs: z.int().positive().max(30_000).optional() }).optional(),
    replaceQueuedJobId: z.uuid().optional(),
    alignFootContactLayerId: z.uuid().optional(),
    audit: RehearsalObservationAuditSchema.optional(),
    // Optional explicitly calibrated shoe anchors in composed output pixels.
    follow: z.strictObject({
      width: z.int().min(2).max(8192), height: z.int().min(2).max(8192),
      targets: z.array(FollowTargetSchema).min(1).max(4).optional(),
      tracks: FollowTracksSchema.optional(),
    }).optional(),
    methodTrial: z.strictObject({
      method: RehearsalFollowMethodSchema,
      // Bind only an actor in this Shot; manual points also belong to this trial.
      target: FollowTargetSchema.optional(),
      occludedFrames: z.array(z.int().nonnegative()).max(24).optional(),
      tracks: FollowTracksSchema.optional(),
    }).optional(),
  }).refine(({ projectTimeline, editorialSequenceId, startFrame, endFrame, audit, alignFootContactLayerId, priorityFrames, previewInitialPlayback, beatAnchor, editorialOccurrenceId, retryOf, reuseOf, replaceQueuedJobId, follow, reuseUnchangedShot, flatMotionReuse, methodTrial }) =>
    !(projectTimeline && editorialSequenceId) &&
    (previewInitialPlayback !== 'target' || (!!priorityFrames?.length && !audit && !alignFootContactLayerId && !follow)) &&
    (!beatAnchor || (previewInitialPlayback === 'target' && !methodTrial && (!editorialSequenceId || !!editorialOccurrenceId))) &&
    !(retryOf && reuseOf) && (!replaceQueuedJobId || !(retryOf || reuseOf || audit || alignFootContactLayerId)) &&
    (!reuseUnchangedShot || (!!reuseOf && !(follow || audit || alignFootContactLayerId))) &&
    (!flatMotionReuse || !(follow || audit || alignFootContactLayerId || reuseUnchangedShot || replaceQueuedJobId) &&
      (Boolean(retryOf) || Boolean(flatMotionReuse.sourceCandidateId) === Boolean(reuseOf))) &&
    endFrame >= startFrame && endFrame - startFrame < (projectTimeline || editorialSequenceId ? MAX_PROJECT_REHEARSAL_FRAMES : 2 * MAX_OBSERVATION_SAMPLES) &&
    (!priorityFrames || (new Set(priorityFrames).size === priorityFrames.length &&
      priorityFrames.every(frame => frame >= startFrame && frame <= endFrame))) &&
    [audit?.fixedSupport, audit?.loopSeam, audit?.intentionalSlide, audit?.stagedOverlap, ...(audit?.jointContinuity ?? [])].every(rule => !rule || rule.endFrame >= rule.startFrame &&
      rule.startFrame >= startFrame && rule.endFrame <= endFrame) &&
    (!audit?.jointContinuity || !projectTimeline && !editorialSequenceId) &&
    (audit?.notes?.every(note => note.frame >= startFrame && note.frame <= endFrame) ?? true) &&
    (!audit?.eyeOcclusion || !projectTimeline && (!editorialSequenceId || endFrame - startFrame < 24) &&
      (audit.eyeOcclusion.ignoredFrames?.every(frame => frame >= startFrame && frame <= endFrame) ?? true)) &&
    (!audit?.gripSlip || !projectTimeline && !editorialSequenceId &&
      audit.gripSlip.gripStartFrame >= startFrame && audit.gripSlip.releaseFrame <= endFrame + 1),
    'Select up to 24 Shot frames or 120 consecutive project or sequence frames.').optional(),
  perCandidateSamples: z.array(z.strictObject({
    candidateId: z.uuid(), samples: ObservationSamplesSchema,
    beatLabels: z.array(z.string().trim().min(1).max(64)).max(MAX_OBSERVATION_SAMPLES).optional(),
  })).min(1).max(5).optional(),
  reachProbe: ObservationReachProbeSchema.optional(),
  delivery: z.enum(['png', 'geometry']).optional(), includeContactSheet: z.boolean().optional(),
  layerIds: z.array(z.uuid()).min(1).max(24).optional(), includeTrajectory: z.boolean().optional(),
  output: ObservationOutputSchema.optional(), region: ExportObservationRegionSchema.optional(),
  cameraMode: z.enum(['static', 'speaker-focus']).optional(),
}).refine(({ candidateIds, samples, perCandidateSamples: per, continuous }) =>
  continuous ? !samples && !per
    : per ? !samples && per.length === candidateIds.length && candidateIds.every(id => per.some(row => row.candidateId === id)) : !!samples,
'Choose continuous frames, common samples or one sample plan for each candidate.')
  .refine(a => !a.candidateVersions || (a.candidateVersions.length === a.candidateIds.length &&
    a.candidateVersions.every((row, i) => row.id === a.candidateIds[i])), 'Match the selected candidate IDs and versions exactly.')
  .refine(a => !a.continuous || (a.delivery !== 'geometry' && !a.region &&
    (a.continuous.audit?.notes?.every(note => a.candidateIds.includes(note.candidateId)) ?? true) &&
    (!a.continuous.audit?.gripSlip || (a.candidateIds.length >= 2 && a.candidateIds.includes(a.continuous.audit.gripSlip.referenceId))) &&
    (() => {
      const range = a.continuous!;
      const trial = range.methodTrial;
      const tracks = range.follow?.tracks ?? trial?.tracks ?? [];
      const inRange = (frame: number) => frame >= range.startFrame && frame <= range.endFrame;
      return (!trial || (!range.follow && !range.alignFootContactLayerId && !range.reuseOf && !range.replaceQueuedJobId &&
        a.candidateIds.length === 3 && a.candidateIds[0] === a.setId &&
        new Set(trial.occludedFrames).size === (trial.occludedFrames?.length ?? 0) && (trial.occludedFrames?.every(inRange) ?? true))) &&
        new Set(tracks.map(track => track.candidateId)).size === tracks.length &&
        tracks.every(track => a.candidateIds.includes(track.candidateId) &&
          new Set(track.frames.map(frame => frame.frameIndex)).size === track.frames.length &&
          track.frames.every(frame => inRange(frame.frameIndex)));
    })()),
  'Continuous observation needs full composed frames and unique calibrated tracks within its frame range.')
  .refine(a => !a.continuous?.projectTimeline || (!a.layerIds && !a.includeTrajectory && !a.reachProbe &&
    Object.keys(a.continuous).every(key => ['projectTimeline', 'startFrame', 'endFrame', 'priorityFrames',
      'previewInitialPlayback', 'beatAnchor', 'reuseOf', 'retryOf'].includes(key))),
  'Project playback uses the native cut and full composed frames.')
  .refine(a => !a.continuous?.editorialSequenceId || (!a.layerIds && !a.includeTrajectory && !a.reachProbe &&
    Object.keys(a.continuous).every(key => ['editorialSequenceId', 'editorialOccurrenceId', 'editorialReview', 'startFrame', 'endFrame',
      ...(a.continuous?.editorialReview ? [] : ['priorityFrames', 'previewInitialPlayback', 'beatAnchor', 'reuseOf', 'audit'])].includes(key)) &&
    (!a.continuous.audit || Boolean(a.continuous.editorialOccurrenceId && a.continuous.audit.eyeOcclusion &&
      Object.keys(a.continuous.audit).every(key => ['eyeOcclusion', 'pictureComparison'].includes(key))))),
  'Editorial comparison uses a bounded sequence range, not individual Shot probes or partial retries.')
  .refine(a => !a.continuous?.editorialOccurrenceId || Boolean(a.continuous.editorialSequenceId && !a.continuous.editorialReview),
  'Selecting an editorial occurrence requires a non-review editorial sequence range.')
  .refine(a => !a.continuous?.editorialReview || Boolean(a.continuous.editorialSequenceId &&
    a.candidateIds.length >= 2 && a.candidateIds[0] === a.setId && a.delivery !== 'geometry'),
  'Editorial review compares an exact appearance with the original and at least one candidate.')
  .refine(a => !a.reachProbe || a.delivery === 'geometry', 'Reach measurements require geometry delivery.')
  .refine(a => !(a.samples?.kind === 'reach-window' || a.perCandidateSamples?.some(row => row.samples.kind === 'reach-window')) ||
    !!a.reachProbe && a.delivery === 'geometry', 'Reach window requires a native geometry reach probe.')
  .refine(a => a.delivery !== 'geometry' || !(a.includeContactSheet || a.region || a.output), 'Geometry has no image output.');
export type ObserveRehearsalAction = z.infer<typeof ObserveRehearsalActionSchema>;

/** A local repair may only use the two unfiltered, same-clock stage views. */
export function faceRepairComparison(setId: string, jobId: string, expectedRevision: number, shotId: string,
  range: { startFrame: number; endFrame: number }, original: { id: string; version: number }, candidate: { id: string; version: number },
  occurrence?: { sequenceId: string; occurrenceId: string }) {
  return ObserveRehearsalActionSchema.parse({ kind: 'observe', setId, shotId, jobId, expectedRevision,
    candidateIds: [original.id, candidate.id],
    candidateVersions: [original, candidate].map(({ id, version }) => ({ id, version })),
    continuous: { startFrame: range.startFrame - 1, endFrame: range.endFrame + 1,
      ...(occurrence ? { editorialSequenceId: occurrence.sequenceId, editorialOccurrenceId: occurrence.occurrenceId } :
        { audit: { pictureComparison: { referenceId: original.id, candidateId: candidate.id } } }) },
    output: { width: 640, height: 360 } });
}

const observationControlScope = { jobId: z.uuid(), ...scope, expectedRevision: z.int().nonnegative() };
export const RehearsalObservationControlSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.enum(['status', 'cancel', 'open', 'open-target-preview', 'invalidate-target-preview']), ...observationControlScope }),
  z.strictObject({ operation: z.literal('read-priority'), ...observationControlScope, frameIndex: z.int().nonnegative() }),
  z.strictObject({ operation: z.literal('read-occlusion-picture'), ...observationControlScope, candidateId: z.uuid(), candidateVersion: z.int().positive(), frameIndex: z.int().nonnegative(), problem: z.literal(true).optional() }),
  z.strictObject({ operation: z.literal('start-silhouette'), ...observationControlScope, shotId: z.uuid(),
    samples: ObservationSilhouetteWindowSchema, silhouetteProbe: ObservationSilhouetteProbeSchema }),
  z.strictObject({ operation: z.enum(['status-silhouette', 'cancel-silhouette']), ...observationControlScope }),
]);
export type RehearsalObservationControl = z.infer<typeof RehearsalObservationControlSchema>;

/** Renderer-to-Main only; never included in a socket job receipt. */
export const RehearsalObservationSourceSchema = z.strictObject({
  status: z.literal('observation-ready'), setId: z.uuid(), shotId: z.uuid(), revision: z.int().nonnegative(),
  variants: z.array(z.strictObject({
    id: z.uuid(), version: z.int().positive(), label: z.string().min(1).max(120), changes: z.array(RehearsalChangeSchema),
    comicListenerOccurrence: ComicListenerOccurrenceProjectionSchema.optional(),
  })).min(1).max(5),
});
export type RehearsalObservationVariant = z.infer<typeof RehearsalObservationSourceSchema>['variants'][number];

export function rehearseSequenceStart<T extends z.ZodType>(operation: T) {
  return z.strictObject({ kind: z.literal('start-sequence'), planId: z.uuid(), expectedRevision: TimeMsSchema,
    liveReview: z.boolean().optional(),
    expectedBaseline: z.hash('sha256').optional(),
    goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32),
    variant: z.strictObject({ label: z.string().trim().min(1).max(120), operations: z.array(operation).min(1).max(192) }),
    steps: z.array(z.strictObject({ id: z.uuid(), dependsOn: z.array(z.uuid()).max(192),
      outputProperty: z.string().min(1).max(80).optional(),
      input: z.strictObject({ producerStepId: z.uuid(), property: z.string().min(1).max(80) }).optional(),
    })).min(1).max(192).optional(),
  }).refine(plan => {
    if (!plan.steps) return true;
    if (plan.steps.length !== plan.variant.operations.length) return false;
    const seen = new Set<string>();
    for (const step of plan.steps) {
      if (seen.has(step.id) || new Set(step.dependsOn).size !== step.dependsOn.length ||
          step.dependsOn.some(id => !seen.has(id)) ||
          step.input && (!step.dependsOn.includes(step.input.producerStepId) ||
            plan.steps.find(row => row.id === step.input!.producerStepId)?.outputProperty !== step.input.property)) return false;
      seen.add(step.id);
    }
    return true;
  }, 'Each dependency must name a unique preceding step.');
}

export const MAX_REHEARSAL_VARIANT_OPERATIONS = 48;

export function makeDesktopRehearsalSchema<T extends z.ZodType>(operation: T) {
  const variant = z.strictObject({ label: z.string().trim().min(1).max(120), operations: z.array(operation).min(1).max(MAX_REHEARSAL_VARIANT_OPERATIONS) });
  const direction = z.string().trim().min(1).max(60);
  return z.strictObject({ name: z.literal('rehearsal'), ...scope, action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('asset-replacement-plan'), expectedRevision: TimeMsSchema, ...AssetReplacementInputFields }),
    z.strictObject({ kind: z.literal('asset-replacement-start'), expectedRevision: TimeMsSchema, ...AssetReplacementInputFields,
      controlShotIds: z.array(z.uuid()).max(8).optional(),
    }),
    z.strictObject({ kind: z.literal('artwork-return-impact'), expectedRevision: TimeMsSchema,
      input: ShotArtworkReturnInputSchema.extend({
        targets: z.array(z.strictObject({ layerId: z.uuid(), partId: z.uuid().optional() })).min(1).max(128).optional(),
      }), scopeShotIds: z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length).optional(),
    }).refine(action => !action.input.targets || !!action.scopeShotIds, 'Explicit artwork targets require exact Shot scope.'),
    z.strictObject({ kind: z.literal('occurrence-sound-ack'), setId: z.uuid(), acceptanceReceipt: z.uuid() }),
    z.strictObject({ kind: z.literal('occurrence-sound-find'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid(), expectedSetId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('occurrence-sound-start'), expectedRevision: TimeMsSchema,
      input: z.strictObject({ sequenceId: z.uuid(), occurrenceId: z.uuid(), cueId: z.uuid(), clipId: z.uuid(),
        takeId: z.uuid().nullable(), sourceSha256: z.hash('sha256'), sourceAssetId: z.uuid(), detach: z.literal(true).optional() }) }),
    z.strictObject({ kind: z.literal('occurrence-sound-preview'), expectedRevision: TimeMsSchema, setId: z.uuid(),
      candidateTakeId: z.uuid(), sourceAssetId: z.uuid() }),
    z.strictObject({ kind: z.literal('occurrence-sound-accept'), expectedRevision: TimeMsSchema, setId: z.uuid(),
      candidateTakeId: z.uuid(), sourceAssetId: z.uuid(), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('occurrence-key-find'), expectedRevision: TimeMsSchema, sequenceId: z.uuid(), occurrenceId: z.uuid() }),
    z.strictObject({ kind: z.literal('occurrence-key-start'), expectedRevision: TimeMsSchema, input: OccurrenceKeyReworkInputSchema }),
    z.strictObject({ kind: z.literal('occurrence-key-review'), expectedRevision: TimeMsSchema, setId: z.uuid(),
      preview: z.enum(['original', 'current', 'candidate']).optional(),
      comparison: z.strictObject({ candidateTakeId: z.uuid(), frame: z.int().nonnegative() }).optional() }),
    z.strictObject({ kind: z.literal('occurrence-key-accept'), expectedRevision: TimeMsSchema, setId: z.uuid(),
      candidateTakeId: z.uuid(), confirm: z.literal(true) }),
    z.strictObject({ kind: z.literal('ensemble-rhythm-start'), expectedRevision: TimeMsSchema, shotId: z.uuid(),
      selection: EnsembleRhythmSelectionSchema, anchorCueId: z.uuid(), movingCueId: z.uuid(), actorEventId: z.uuid(),
      cameraFraming: z.strictObject({ layerId: z.uuid(), keyTimeMs: TimeMsSchema }).optional(),
      seatStartMs: TimeMsSchema.optional(),
      handoff: z.strictObject({ propId: z.uuid(), startMs: TimeMsSchema }).optional(),
      partner: z.strictObject({ eventId: z.uuid(), contact: z.strictObject({
        offsetFrames: z.int().min(0).max(120), actorPartId: z.string().min(1).max(160), partnerPartId: z.string().min(1).max(160),
        actorX: z.number().min(0).max(1), actorY: z.number().min(0).max(1),
        partnerX: z.number().min(0).max(1), partnerY: z.number().min(0).max(1),
      }).optional() }).optional(),
      foot: z.strictObject({ markerId: z.uuid(), landingMarkerId: z.uuid(), footBoneId: z.uuid(),
        supportLayerId: z.uuid(), supportMarkId: z.uuid(), heelLiftDeg: z.number().finite().positive().max(45),
        delayFrames: z.int().min(0).max(92) }).optional(),
      grip: z.strictObject({ handBoneId: z.uuid(), targetLayerId: z.uuid(), gripMarkId: z.uuid(),
        approachOffsetFrames: z.int().min(0).max(120), contactOffsetFrames: z.int().min(1).max(120),
        recoveryOffsetFrames: z.int().min(2).max(120),
      }).refine(row => row.approachOffsetFrames < row.contactOffsetFrames && row.contactOffsetFrames < row.recoveryOffsetFrames,
        'Select ordered approach, grip and recovery offsets in the selected actor event.').optional(),
    }).refine(row => row.anchorCueId !== row.movingCueId && row.selection.markerIds.length === 2 && row.selection.lockedIntervals.length === 1,
      'Select two source beats, one interval, and two distinct existing target cues.'),
    z.strictObject({ kind: z.literal('start'), expectedRevision: z.number().int().nonnegative(),
      goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32), variants: z.array(variant).min(1).max(32),
      allowSharedDefinitions: z.boolean().optional(), allowSharedScenes: z.boolean().optional() }),
    rehearseSequenceStart(operation),
    z.strictObject({ kind: z.literal('sequence-status'), setId: z.uuid(), receiptMode: ReceiptModeSchema.optional() }),
    z.strictObject({ kind: z.literal('sequence-retain'), setId: z.uuid(), expectedRevision: TimeMsSchema, pause: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('sequence-recall'), setId: z.uuid(), expectedRevision: TimeMsSchema }),
    z.strictObject({ kind: z.literal('sequence-continue'), setId: z.uuid(), expectedReceiptId: z.uuid(), planId: z.uuid(),
      expectedRevision: TimeMsSchema, replacement: operation.optional() }),
    z.strictObject({ kind: z.literal('sequence-prepare-new'), setId: z.uuid(), expectedReceiptId: z.uuid(), planId: z.uuid(),
      expectedRevision: TimeMsSchema, replacement: operation }),
    z.strictObject({ kind: z.literal('sequence-list'), expectedRevision: TimeMsSchema }),
    z.strictObject({ kind: z.literal('sequence-discard'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      expectedReceiptId: z.uuid() }),
    z.strictObject({ kind: z.literal('start-batch'), planId: z.uuid(), expectedRevision: TimeMsSchema,
      goal: z.string().trim().min(1).max(240), shotIds: z.array(z.uuid()).min(1).max(32),
      variants: z.array(variant.extend({ direction: direction.optional() })).min(1).optional(),
      grid: RehearsalBatchGridSchema.optional(),
      lockedPaths: z.array(z.array(RehearsalSelectorSchema).min(3).max(32)).min(1).max(32).optional(),
      autoAdvance: z.literal(true).optional() }).refine(action => Boolean(action.variants) !== Boolean(action.grid),
      'Choose exactly one of explicit variants or a parameter grid.'),
    z.strictObject({ kind: z.literal('batch-status'), setId: z.uuid(),
      offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(32).optional() }),
    z.strictObject({ kind: z.literal('batch-shortlist'), setId: z.uuid(),
      retainScreening: z.strictObject({ receiptId: z.uuid(), expectedRevision: TimeMsSchema }).optional(),
      verifyCachedBasis: z.literal(true).optional(),
      limit: z.int().min(1).max(5).optional(),
      preferredDirections: z.array(direction).min(1).max(5).refine(rows => new Set(rows).size === rows.length).optional(),
      contactSound: RehearsalContactSoundSchema.extend({
        shotId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length),
      }).optional(),
      ranking: RehearsalBatchRankingSchema.optional(),
    }).refine(action => !(action.ranking && action.contactSound) && (!action.retainScreening || !!action.ranking?.allPrepared) && (!action.verifyCachedBasis || !action.retainScreening && !!action.ranking?.allPrepared && action.ranking.maxNewMeasurements === 0), 'Choose weighted ranking or the standalone contact clock; retention requires all-prepared screening.'),
    z.strictObject({ kind: z.literal('batch-screening-list'), shotId: z.uuid(), expectedRevision: TimeMsSchema }),
    z.strictObject({ kind: z.literal('batch-screening-recall'), receiptId: z.uuid(), expectedRevision: TimeMsSchema,
      weights: z.strictObject({ geometry: BatchRankWeight, sound: BatchRankWeight.optional() }).optional(), verifyResume: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('batch-screening-observation'), receiptId: z.uuid(), expectedRevision: TimeMsSchema, jobId: z.uuid() }),
    z.strictObject({ kind: z.literal('batch-screening-discard'), receiptId: z.uuid(), expectedRevision: TimeMsSchema, requestDigest: z.hash('sha256'), archiveOnly: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('batch-refresh-media'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      expectedBaseline: z.hash('sha256'), changedAssetIds: z.array(z.uuid()).min(1).max(100).refine(ids => new Set(ids).size === ids.length) }),
    z.strictObject({ kind: z.literal('batch-replace-artwork'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      expectedBaseline: z.hash('sha256'), oldAssetId: z.uuid(), newAssetId: z.uuid() }).refine(action => action.oldAssetId !== action.newAssetId),
    z.strictObject({ kind: z.literal('batch-rebuild'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      expectedBaseline: z.hash('sha256'), number: z.int().min(1).max(MAX_GRID_CANDIDATES) }),
    z.strictObject({ kind: z.literal('batch-advance'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      candidateIds: z.array(z.uuid()).min(1).max(8).refine(ids => new Set(ids).size === ids.length),
      retryFailed: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('voice-sample-search'), expectedRevision: TimeMsSchema, search: VoiceSampleSearchSchema }),
    z.strictObject({ kind: z.literal('voice-audition'), expectedRevision: TimeMsSchema, input: VoiceAuditionInputSchema }),
    z.strictObject({ kind: z.literal('voice-audition-reveal'), setId: z.uuid(), candidateId: z.uuid() }),
    IntentRehearsalStart, DirectorStyleCameraStart, DirectorStyleSoundStart, DirectorStyleGazeStart, DirectorStyleSceneStart, IntentRehearsalNote, IntentRehearsalReveal,
    z.strictObject({ kind: z.literal('casting-audition'), expectedRevision: TimeMsSchema, input: CastingAuditionInputSchema }),
    z.strictObject({ kind: z.literal('combine-reference-phases'), expectedRevision: TimeMsSchema, label: z.string().trim().min(1).max(120),
      picks: z.array(ReferencePhasePickSchema).min(1).max(6) }),
    z.strictObject({ kind: z.literal('repair-start'), expectedRevision: TimeMsSchema, scope: RehearsalRepairScopeSchema }),
    z.strictObject({ kind: z.literal('repair-derive'), setId: z.uuid(), expectedRevision: TimeMsSchema, attempt: RehearsalRepairAttemptSchema, attemptId: z.uuid().optional() }),
    z.strictObject({ kind: z.literal('repair-batch'), expectedRevision: TimeMsSchema,
      items: z.array(z.strictObject({ setId: z.uuid(), attempt: RepairAttemptSchema })).min(1).max(8) }),
    z.strictObject({ kind: z.literal('repair-review'), setId: z.uuid(), candidateId: z.uuid(), expectedRevision: TimeMsSchema,
      verdict: RepairVerdictSchema }),
    z.strictObject({ kind: z.literal('comic-listener-local'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      ...ComicListenerLocalReceiptSchema.shape }),
    z.strictObject({ kind: z.literal('derive'), setId: z.uuid(), candidateId: z.uuid().optional(), variant }),
    z.strictObject({ kind: z.literal('compare'), setId: z.uuid(), candidateIds: z.array(z.uuid()).min(1).max(32), includeValues: z.boolean().optional() }),
    ObserveRehearsalActionSchema,
    z.strictObject({ kind: z.literal('combine-batches'), expectedRevision: TimeMsSchema, label: z.string().trim().min(1).max(120),
      picks: z.array(z.strictObject({ setId: z.uuid(), candidateVersion: z.int().positive(), pick })).min(2).max(32)
        .refine(rows => new Set(rows.map(row => row.setId)).size >= 2, 'Choose at least two distinct batches.') }),
    z.strictObject({ kind: z.literal('combine'), setId: z.uuid(), label: z.string().trim().min(1).max(120),
      expectedRevision: z.number().int().nonnegative().optional(),
      picks: z.array(pick).min(1).max(32),
      conflictPolicy: z.enum(['report', 'prefer-first', 'prefer-last', 'skip-conflicts']).optional(),
      resolutions: z.array(conflictResolution).max(256).optional() }),
    z.strictObject({ kind: z.literal('close-preview'), setId: z.uuid(), expectedRevision: TimeMsSchema,
      previewGeneration: z.int().positive() }),
    z.strictObject({ kind: z.literal('preview'), setId: z.uuid(), candidateId: z.uuid(), shotId: z.uuid(),
      currentCandidate: z.strictObject({ revision: z.int().nonnegative(), version: z.int().positive() }).optional(),
      auditLocation: RehearsalAuditLocatorSchema.extend({ revision: z.int().nonnegative() }).optional() }),
    z.strictObject({ kind: z.literal('confirm'), setId: z.uuid(), candidateId: z.uuid(), expectedRevision: z.number().int().nonnegative(),
      repairApproval: z.literal(true).optional(),
      faceComparisonJobId: z.uuid().optional(),
      directorNote: z.string().trim().min(1).max(160).optional(),
      reviewOccurrence: EditorialCueLocation.extend({ shotId: z.uuid() }).optional(),
      styleSourceWide: z.literal(true).optional(),
      authorizeSharedImpact: z.boolean().optional(),
      acceptPartialMedia: z.boolean().optional(),
      adoption: RehearsalAdoptionSchema.optional(),
      observeAfter: z.strictObject({
        shotId: z.uuid(), jobId: z.uuid(), samples: ObservationSamplesSchema,
        output: ObservationOutputSchema.optional(), region: ExportObservationRegionSchema.optional(),
        cameraMode: z.enum(['static', 'speaker-focus']).optional(), compareToJobId: z.uuid().optional(),
        delivery: z.enum(['png', 'geometry']).optional(),
      }).optional() }).refine(action => action.adoption?.mode !== 'check' || !action.observeAfter && !action.acceptPartialMedia,
        'An adoption check does not start delivery or accept missing media.'),
    z.strictObject({ kind: z.literal('extract-motion'), setId: z.uuid(), candidateId: z.uuid(),
      expectedRevision: z.number().int().nonnegative(), shotId: z.uuid(), layerId: z.uuid(),
      title: z.string().trim().min(1).max(120), startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('retain'), setId: z.uuid(), candidateId: z.uuid(), draftId: RehearsalDraftIdSchema.optional(),
      returnReview: ReturnReviewSchema.optional(), expectedRevision: z.number().int().nonnegative() }),
    z.strictObject({
      kind: z.literal('resume'),
      draftId: RehearsalDraftIdSchema,
      expectedRevision: z.number().int().nonnegative(),
      occurrencePreview: z.strictObject({
        variant: z.enum(['original', 'candidate']),
        sequenceId: z.uuid(),
        occurrenceId: z.uuid(),
        frame: z.int().nonnegative().optional(),
      }).optional(),
      occurrenceContinue: z.strictObject({
        sequenceId: z.uuid(),
        occurrenceId: z.uuid(),
        deltaFrames: z.int().min(-24).max(24).refine(value => value !== 0, '偏移帧数不能为零。'),
      }).optional(),
    }).refine(action => !(action.occurrencePreview && action.occurrenceContinue), '回看旧档与基于当前版本续改请分开执行。'),
    z.strictObject({ kind: z.literal('list-drafts'), expectedRevision: z.int().nonnegative(),
      offset: z.int().nonnegative().optional(), limit: z.int().min(1).max(50).optional() }),
    z.strictObject({ kind: z.literal('discard-draft'), draftId: RehearsalDraftIdSchema, expectedRevision: z.number().int().nonnegative(),
      expectedSource: DraftSourceSchema.optional() }),
    z.strictObject({ kind: z.literal('release'), setId: z.uuid(), candidateId: z.uuid().optional() }),
  ]) });
}
