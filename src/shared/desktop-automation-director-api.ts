import { StoryLocationSchema } from '../domain/models/editorialStoryLocation';
import { MuseHistorySelectionSchema } from './muse-search-api';
import { ReceiptModeSchema } from './receipt-mode';
import { z } from 'zod';
import { DirectorStyleGazeLocationSchema } from './director-intent-rehearsal-api';
import { animationTargetIdentity, AnimationTargetRefSchema } from '../domain/models/animationCore';
import type { Project } from '../domain/models/project';
import type { RehearsalSelector } from '../domain/models/shotTake';
import { RehearsalChangeSchema, RehearsalDeferredBeatsSchema, ShotArtworkVersionsSchema } from './desktop-automation-rehearsal-api';

export const MAX_DIRECTOR_RECEIPT_BYTES = 256 * 1024;
const DirectorSelectionSchema = z.strictObject({ candidateId: z.uuid(), candidateVersion: z.number().int().positive(), selectionId: z.uuid().optional() });
const ConfirmedRehearsalSchema = z.strictObject({ setId: z.uuid(), candidateId: z.uuid(), candidateVersion: z.int().positive() });
export type DirectorSelection = z.infer<typeof DirectorSelectionSchema>;
export const directorSelectionKey = ({ candidateId, candidateVersion, selectionId }: DirectorSelection) =>
  `${candidateId}:${candidateVersion}${selectionId ? `:${selectionId}` : ''}`;
/** Read only exact authored native motion keys, never infer a location from a
 * whole layer/track replacement or a similarly named cue. */
export function directorMotionKeyLocator(path: readonly RehearsalSelector[]) {
  const [root, shot, collection, layer, motion, tracks, track, keys, time] = path;
  const field = (part?: RehearsalSelector) => part && 'field' in part ? part.field : undefined;
  if (field(root) !== 'shots' || !shot || !('id' in shot) || field(collection) !== 'layers' ||
      !layer || !('id' in layer) || field(motion) !== 'shotMotion' || field(tracks) !== 'tracks' ||
      !track || !('track' in track) || field(keys) !== 'keys' || !time || !('timeMs' in time)) return;
  const split = track.track.lastIndexOf('/');
  if (split < 0) return;
  try {
    const identity: unknown = JSON.parse(track.track.slice(0, split));
    if (!Array.isArray(identity)) return;
    const [kind, layerId, targetId] = identity;
    const target = AnimationTargetRefSchema.safeParse({ kind, layerId,
      ...(kind === 'character-part' ? { partId: targetId } : kind === 'character-bone' ? { boneId: targetId } : {}) });
    if (!target.success || target.data.kind === 'character-node' || target.data.layerId !== layer.id ||
        animationTargetIdentity(target.data) !== track.track.slice(0, split)) return;
  } catch { return; }
  return { shotId: shot.id, layerId: layer.id, timeMs: time.timeMs, track: track.track };
}
/** Existing root-retime callers continue to require the exact layer target. */
export function directorRootKeyLocator(path: readonly RehearsalSelector[]) {
  const key = directorMotionKeyLocator(path);
  return key?.track.startsWith(animationTargetIdentity({ kind: 'layer', layerId: key.layerId }) + '/') ? key : undefined;
}
export const DirectorReviewLocationSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(), timeMs: z.int().nonnegative(), track: z.string().min(1),
  sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().nullable(), nativeTakeId: z.uuid().nullable(), frame: z.int().nonnegative(),
  contextEventIds: z.array(z.uuid()).max(128),
});
export type DirectorReviewLocation = z.infer<typeof DirectorReviewLocationSchema>;
const DirectorReverseGroupSchema = z.strictObject({ shotId: z.uuid(), kind: z.enum(['title', 'content', 'shared', 'sound']) });
export type DirectorReverseGroup = z.infer<typeof DirectorReverseGroupSchema>;
const DirectorReverseGroupsSchema = z.array(DirectorReverseGroupSchema).min(1).max(64)
  .refine(groups => new Set(groups.map(({ shotId, kind }) => `${shotId}:${kind}`)).size === groups.length, 'Reverse groups must be unique.');
const StyleOccurrenceSchema = z.strictObject({
  sequenceId: z.uuid(), occurrenceId: z.uuid(), takeId: z.uuid().nullable(),
  nativeTakeId: z.uuid().nullable(), sourceInMs: z.int().nonnegative(), sourceOutMs: z.int().positive(),
});
export type StyleOccurrence = z.infer<typeof StyleOccurrenceSchema>;
const StyleRevisionScopeSchema = z.strictObject({
  shotId: z.uuid(), startMs: z.int().nonnegative(), endMs: z.int().nonnegative(), occurrence: StyleOccurrenceSchema,
}).refine(row => row.startMs <= row.endMs && row.occurrence.sourceInMs <= row.startMs &&
  row.startMs < row.occurrence.sourceOutMs && row.endMs <= row.occurrence.sourceOutMs);

/** Read-only locator: an exact active native Take and chosen source segment.
 * It may be one of several appearances; this does not authorize a native edit. */
export function locateStyleOccurrence(project: Project, scope: { shotId: string; startMs: number; endMs: number },
  requested: { shotId: string; sequenceId: string; occurrenceId: string }): StyleOccurrence | undefined {
  if (scope.shotId !== requested.shotId) return;
  const rows = (project.editorialSequences ?? []).flatMap(sequence =>
    sequence.occurrences.filter(row => row.shotId === scope.shotId).map(row => ({ row, sequenceId: sequence.id })));
  const matched = rows.find(({ row, sequenceId }) => sequenceId === requested.sequenceId && row.id === requested.occurrenceId);
  if (!matched) return;
  const { row, sequenceId } = matched;
  const takeSet = project.shotTakes?.find(set => set.shotId === scope.shotId);
  const nativeTakeId = takeSet?.activeId ?? null;
  if (sequenceId !== requested.sequenceId || row.id !== requested.occurrenceId ||
      row.rehearsalDraft || row.exchange?.gap || (row.takeId && row.takeId !== nativeTakeId) ||
      (takeSet && !takeSet.takes.some(take => take.id === nativeTakeId)) ||
      scope.startMs < row.sourceInMs || scope.endMs > row.sourceOutMs || scope.startMs >= row.sourceOutMs) return;
  return { sequenceId, occurrenceId: row.id, takeId: row.takeId ?? null, nativeTakeId,
    sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs };
}

export function needsExplicitStyleScope(project: Project, shotId: string) {
  const active = project.shotTakes?.find(set => set.shotId === shotId)?.activeId;
  const uses = (project.editorialSequences ?? []).flatMap(sequence =>
    sequence.occurrences.filter(row => row.shotId === shotId && !row.exchange?.gap));
  return uses.length > 1 || uses.some(row => row.takeId && row.takeId !== active);
}

/** Native source-wide adoption remains distinct from read-only location. */
export function captureStyleOccurrence(project: Project, scope: { shotId: string; startMs: number; endMs: number },
  requested: { shotId: string; sequenceId: string; occurrenceId: string }): StyleOccurrence | undefined {
  const uses = (project.editorialSequences ?? []).reduce((count, sequence) =>
    count + sequence.occurrences.filter(row => row.shotId === scope.shotId).length, 0);
  return uses === 1 ? locateStyleOccurrence(project, scope, requested) : undefined;
}

const DirectorRevisionSchema = z.strictObject({
  kind: z.enum(['reverse', 'restore']), reviewId: z.uuid(), selection: DirectorSelectionSchema.optional(),
  preserveConflicts: z.literal(true).optional(),
  groups: DirectorReverseGroupsSchema.optional(),
});
export const DirectorReceiptSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  shotIds: z.array(z.uuid()).min(1).max(32),
  sharedScope: z.literal(true).optional(),
  sharedShotIds: z.array(z.uuid()).optional(),
  coupledSceneShotIds: z.array(z.uuid()).optional(),
  revisionOf: DirectorRevisionSchema.optional(),
  styleRevisionScope: StyleRevisionScopeSchema.optional(),
  // Immediate changes undo this transaction. The smaller free-to-current
  // delta keeps later switches independent of discarded history.
  styleSwitch: z.strictObject({
    previousReviewId: z.uuid(), owned: z.array(RehearsalChangeSchema).max(512), keptChannel: z.enum(['sound', 'gaze']).optional(),
  }).optional(),
  confirmedRehearsal: ConfirmedRehearsalSchema.optional(),
  styleChoice: z.strictObject({
    mode: z.enum(['style-camera', 'style-sound', 'style-gaze', 'style-scene']),
    references: z.array(z.strictObject({
      channel: z.enum(['sound', 'gaze']),
      selection: MuseHistorySelectionSchema,
      relationship: z.enum(['callback', 'avoid-repeat']),
    })).max(2).refine(rows => new Set(rows.map(row => row.channel)).size === rows.length).optional(),
    source: z.string().min(1).max(500), ruleId: z.string().min(1).max(120).optional(), label: z.string().min(1).max(160),
    candidateId: z.uuid(), candidateVersion: z.int().positive(),
    cameraSwitch: z.strictObject({ previousReviewId: z.uuid(), freeZoom: z.number().finite().min(0.01).max(20) }).optional(),
    soundSwitch: z.strictObject({ previousReviewId: z.uuid(), freeStartMs: z.int().nonnegative() }).optional(),
    occurrence: StyleOccurrenceSchema.optional(),
    gazeLocation: DirectorStyleGazeLocationSchema.optional(),
    soundLocation: z.strictObject({ clipId: z.uuid(), assetId: z.uuid(), anchorDialogueId: z.uuid(),
      anchorVoiceClipId: z.uuid(), startMs: z.int().nonnegative(), endMs: z.int().positive(), offsetMs: z.int().nonnegative(),
      anchorVoiceParts: z.array(z.strictObject({ clipId: z.uuid(), assetId: z.uuid(), name: z.string().min(1).max(200), startMs: z.int().nonnegative(),
        endMs: z.int().positive(), offsetMs: z.int().nonnegative() })).min(1).max(3).optional() })
      .refine(row => row.endMs > row.startMs && (!row.anchorVoiceParts ||
        row.anchorVoiceParts[0]?.clipId === row.anchorVoiceClipId &&
        new Set(row.anchorVoiceParts.map(part => part.clipId)).size === row.anchorVoiceParts.length &&
        row.anchorVoiceParts.every((part, index) => part.endMs > part.startMs &&
          (index === 0 || row.anchorVoiceParts![index - 1]!.endMs <= part.startMs)))).optional(),
    shotId: z.uuid(), startMs: z.int().nonnegative(), endMs: z.int().nonnegative(),
  }).refine(row => (!row.cameraSwitch || row.mode === 'style-camera' && row.startMs === row.endMs) && (!row.soundSwitch || row.mode === 'style-sound' && row.soundLocation && row.soundSwitch.freeStartMs >= row.startMs &&
      row.soundSwitch.freeStartMs + row.soundLocation.endMs - row.soundLocation.startMs <= row.endMs) && row.startMs <= row.endMs && (!row.occurrence ||
    row.occurrence.sourceInMs <= row.startMs && row.startMs < row.occurrence.sourceOutMs &&
    row.endMs <= row.occurrence.sourceOutMs)).optional(),
  savedPerformance: z.strictObject({ savedAt: z.int().nonnegative(), layerId: z.uuid(),
    kind: z.enum(['motion', 'expression']), timeMs: z.int().nonnegative().optional() }).optional(),
  deferredRehearsalBeats: RehearsalDeferredBeatsSchema.optional(),
  artworkVersions: z.array(ShotArtworkVersionsSchema).min(1).max(128).optional(),
  changes: z.array(RehearsalChangeSchema).min(1).max(512),
  sourceSelectionIds: z.array(z.uuid().nullable()).min(1).max(512).optional(),
  reviewLocations: z.array(DirectorReviewLocationSchema).min(1).max(128).optional(),
  exactFrame: z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), timeMs: z.number().int().nonnegative().safe() }).optional(),
  capture: z.strictObject({
    sessionId: z.uuid(),
    instanceId: z.number().int().nonnegative(),
    beforeRevision: z.number().int().nonnegative(),
    afterRevision: z.number().int().positive(),
  }).refine(capture => capture.afterRevision > capture.beforeRevision).optional(),
}).refine(({ id, styleChoice: choice, styleSwitch: switched }) =>
  (!choice?.gazeLocation || choice.mode === 'style-gaze' || choice.mode === 'style-scene') &&
  (!switched || switched.previousReviewId !== id && choice?.gazeLocation && switched.owned.every(({ path }) => {
    const [root, shot, channel, owner, field] = path;
    if (!root || !('field' in root) || root.field !== 'shots' || !shot || !('id' in shot) || shot.id !== choice.shotId ||
      !channel || !('field' in channel) || !owner || !('id' in owner) || !field || !('field' in field)) return false;
    return channel.field === 'layers' && owner.id === choice.gazeLocation?.layerId && field.field === 'shotMotion' ||
      choice.mode === 'style-scene' && channel.field === 'audioClips' && owner.id === choice.soundLocation?.clipId &&
      path.length === 5 && (field.field === 'startMs' || field.field === 'endMs');
  })), 'The switched style must stay on its own actor and cue.')
  .refine(receipt => !receipt.styleRevisionScope || receipt.revisionOf && receipt.shotIds.length === 1 &&
    receipt.shotIds[0] === receipt.styleRevisionScope.shotId && !receipt.sharedScope,
    'An occurrence-bound style revision must stay in its original native Shot.').refine(receipt => !receipt.styleChoice || (!receipt.revisionOf && receipt.shotIds.length === 1 &&
    receipt.shotIds[0] === receipt.styleChoice.shotId && !receipt.sharedScope &&
    (!receipt.styleChoice.cameraSwitch || receipt.styleChoice.cameraSwitch.previousReviewId !== receipt.id &&
      receipt.changes.length === 1 && typeof receipt.changes[0]?.before === 'number' &&
      typeof receipt.changes[0]?.after === 'number' && JSON.stringify(receipt.changes[0].path) === JSON.stringify([
        { field: 'shots' }, { id: receipt.styleChoice.shotId }, { field: 'camera' }, { field: 'keys' },
        { timeMs: receipt.styleChoice.startMs }, { field: 'zoom' },
      ])) &&
    (!receipt.styleChoice.soundSwitch || receipt.styleChoice.soundLocation && receipt.styleChoice.soundSwitch.previousReviewId !== receipt.id &&
      receipt.changes.length === 2 && ['startMs', 'endMs'].every(field => receipt.changes.some(change =>
        typeof change.before === 'number' && typeof change.after === 'number' && JSON.stringify(change.path) === JSON.stringify([
          { field: 'shots' }, { id: receipt.styleChoice!.shotId }, { field: 'audioClips' },
          { id: receipt.styleChoice!.soundLocation!.clipId }, { field },
        ])))) &&
    (!receipt.styleChoice.soundLocation || (
      (receipt.styleChoice.mode === 'style-sound' || receipt.styleChoice.mode === 'style-scene') &&
      receipt.styleChoice.soundLocation.startMs >= receipt.styleChoice.startMs &&
      receipt.styleChoice.soundLocation.endMs <= receipt.styleChoice.endMs &&
      [...receipt.changes, ...receipt.styleSwitch?.owned ?? []].some(({ path }) => {
        const [, shot, channel, clip] = path;
        return shot && 'id' in shot && shot.id === receipt.styleChoice!.shotId &&
          channel && 'field' in channel && channel.field === 'audioClips' &&
          clip && 'id' in clip && clip.id === receipt.styleChoice!.soundLocation!.clipId;
      }))) &&
    (receipt.styleChoice.references?.every(reference => (receipt.styleSwitch?.owned ?? receipt.changes).some(({ path }) => {
      const channel = path[2];
      return channel && 'field' in channel && channel.field === (reference.channel === 'gaze' ? 'layers' : 'audioClips');
    })) ?? true) &&
    receipt.changes.every(({ path }) => {
      const channel = path[2], nativeField = path[4];
      const gaze = channel && 'field' in channel && channel.field === 'layers' &&
        nativeField && 'field' in nativeField && nativeField.field === 'shotMotion';
      const sound = channel && 'field' in channel && channel.field === 'audioClips';
      return receipt.styleChoice?.mode === 'style-camera' ? channel && 'field' in channel && channel.field === 'camera'
        : receipt.styleChoice?.mode === 'style-sound' ? sound
        : receipt.styleChoice?.mode === 'style-gaze' ? gaze : gaze || sound;
    })), 'Style choice must own one native Shot and only its permitted channels.').refine(receipt => !receipt.confirmedRehearsal || (receipt.capture && !receipt.revisionOf),
  'The original confirmation needs its editor commit proof.').refine(receipt => !receipt.deferredRehearsalBeats ||
    (!receipt.revisionOf && receipt.deferredRehearsalBeats.every(beat => receipt.shotIds.includes(beat.shotId))),
  'Deferred notes only describe the original rehearsal scope.').refine(receipt => !receipt.sourceSelectionIds || receipt.sourceSelectionIds.length === receipt.changes.length,
  'Source selection IDs must match the recorded changes.').refine(receipt => receipt.artworkVersions?.every(version =>
    receipt.shotIds.includes(version.shotId) && (receipt.changes.some(({ path: [root, owner] }) =>
      root && 'field' in root && root.field === 'shots' && owner && 'id' in owner && owner.id === version.shotId) ||
      (version.sharedDefinition === true && receipt.sharedScope && receipt.sharedShotIds?.includes(version.shotId) &&
        receipt.changes.some(({ path: [root] }) => root && 'field' in root && root.field === 'characters')))) ?? true,
  'Artwork versions must belong to an updated Shot.').refine(receipt => receipt.changes.every(change => {
  const [root, shot] = change.path;
  if (root && 'field' in root && root.field !== 'shots') return receipt.sharedScope === true;
  return shot && 'id' in shot && receipt.shotIds.includes(shot.id);
}), 'Changes must match the reviewed Shot scope.').refine(receipt => !receipt.reviewLocations || receipt.reviewLocations.every(location =>
  receipt.changes.some((change, index) => {
    const key = directorMotionKeyLocator(change.path);
    return receipt.sourceSelectionIds?.[index] && change.sources?.length && key && key.shotId === location.shotId && key.layerId === location.layerId &&
      key.timeMs === location.timeMs && key.track === location.track;
  })), 'Review locations must identify an exact changed motion key.').refine(({ exactFrame, changes }) => !exactFrame || changes.some(change => {
  const [, shot, collection, layer] = change.path;
  return shot && 'id' in shot && shot.id === exactFrame.shotId &&
    collection && 'field' in collection && collection.field === 'layers' &&
    layer && 'id' in layer && layer.id === exactFrame.layerId;
}), 'The exact observation frame must identify a changed layer.');
export type DirectorReceipt = z.infer<typeof DirectorReceiptSchema>;
export function directorStyleOccurrenceScope(receipt: DirectorReceipt): z.infer<typeof StyleRevisionScopeSchema> | undefined {
  if (receipt.styleRevisionScope) return receipt.styleRevisionScope;
  const choice = receipt.styleChoice;
  return choice?.occurrence && { shotId: choice.shotId, startMs: choice.startMs, endMs: choice.endMs, occurrence: choice.occurrence };
}
const session = z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() });
export const DesktopDirectorCommandSchema = z.strictObject({
  name: z.literal('director.review'), session, expectedRevision: z.number().int().nonnegative(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('list'), afterReviewId: z.uuid().optional(),
      savedShotId: z.uuid().optional(), storyTarget: StoryLocationSchema.optional(), content: z.string().trim().min(1).max(200).optional(), limit: z.number().int().min(1).max(20).optional() }),
    z.strictObject({ kind: z.literal('story-context'), target: StoryLocationSchema,
      draftOffset: z.int().nonnegative().optional(), afterReviewId: z.uuid().optional(), productionOperationId: z.uuid().optional(),
      productionGeneration: z.uuid().optional() }).refine(action => !action.productionGeneration || !!action.productionOperationId),
    z.strictObject({ kind: z.literal('retry-saved'), shotId: z.uuid() }),
    z.strictObject({ kind: z.literal('confirmation'), selection: ConfirmedRehearsalSchema,
      afterReviewId: z.uuid().optional(), limit: z.int().min(1).max(20).optional() }),
    z.strictObject({ kind: z.literal('detail'), reviewId: z.uuid(), comparisonJobId: z.uuid().optional(),
      includeRetainedStill: z.boolean().optional(),
      receiptMode: ReceiptModeSchema.optional(),
    }).refine(action => action.receiptMode !== 'brief' || !(action.comparisonJobId || action.includeRetainedStill),
      'Brief reviews summarize the durable receipt; use standard or higher for evidence.'),
    z.strictObject({ kind: z.literal('retain-still'), reviewId: z.uuid(), comparisonJobId: z.uuid(),
      shotTimeMs: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('reverse'), reviewId: z.uuid(), preview: z.boolean().optional(),
      selection: DirectorSelectionSchema.optional(), operationId: z.uuid().optional(), receiptOnly: z.literal(true).optional(), preserveConflicts: z.literal(true).optional(),
      groups: DirectorReverseGroupsSchema.optional() }).refine(action =>
      !(action.groups && action.selection) && (!action.preserveConflicts || action.selection !== undefined || !action.groups) &&
      (!(action.selection || action.preserveConflicts) || action.preview === true || action.operationId !== undefined) &&
      (!action.receiptOnly || (!action.preview && action.operationId !== undefined)),
    'Choose only one kind of reversals. Applying a source selection requires an operation ID.'),
    z.strictObject({ kind: z.literal('restore'), reviewId: z.uuid(), preview: z.boolean().optional(),
      operationId: z.uuid().optional(), receiptOnly: z.literal(true).optional() }).refine(action =>
      (action.preview === true || action.operationId !== undefined) && (!action.receiptOnly || !action.preview),
    'Applying a restore requires an operation ID.'),
  ]),
});
