import { isAutomaticSpeechDisabled, speechPerformanceMotion, speechStepChanges, type SpeechPerformance, type SpeechArrangement } from './models/speechPerformance';
import type { EditorialSpan } from './selectors/editorialClock';
import { editorialSourceLimits } from './selectors/editorialTiming';
import type { ExportAudioGroup } from './selectors/editorialMix';
import { reachableCompositionShots, resolveCompositionAudioClips } from './composition-playback';
import { resolveLayerCharacter } from './selectors/layerCharacterAppearance';
import type { Project } from './models/project';
import type { Asset } from './models/asset';
import type { FlaGraphicDefinition } from './models/animation';
import { resolveCharacterPartVisualSource } from './models/character';
import { characterBoneProtectedPartIds } from './character-bone-pose';
import {
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicSymbolChildren,
  type FlaGraphicStructureNode,
} from './models/flaGraphicStructure';
import { evaluateFlaGraphicVisual } from './evaluate-fla-graphic';
import { selectFlaGraphicSubtreeVisual } from './fla-graphic-subtree';
import { evaluatePreparedShotAtTime } from './evaluate-shot-at-time';
import { prepareShotCached } from './prepared-shot';
import { resolveLayerAnimationTimeLink } from './animation-time-link';
import { listCharacterActionVisualAssetIds, projectShotMouth } from './selectors/temporalRender';
import { resolveDialogueSpeakerLayer } from './selectors/dialogue-speaker';
import { resolveDialogueVoice } from './selectors/dialogue-voice';
import { resolveLayerVisualParts } from './selectors/visualParts';
import { resolveBackgroundVisualDimensions } from './selectors/canvasLayers';
import { findTalkingAnimation, listCharacterTalkingSources, listTalkingAnimationImageIds, resolveCharacterFaceSource, resolveTalkingAnimationFace } from './selectors/characterFaceSource';
import { audioClipGain, audioClipSourceTimeMs } from './audio-contract';
import {
  scanAssetReferences,
  type AssetReference,
} from './validators/referenceScanner';
import {
  EXPORT_PREPARATION_MAX_ASSETS,
  EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES,
  EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES,
  EXPORT_PREPARATION_SUPPORT_PROFILE,
  isFormalExportMimeTypeSupported,
  type ExportPreparationCameraMode,
  type ExportPreparationIssue,
} from '../shared/export-preparation-types';

export interface ExportPreparationMediaSource {
  asset: Asset;
  usages: string[];
  /** Every sampled use can render the original Adaptive Parts if this file fails. */
  optionalExpression?: true;
}

export interface ExportPreparationBudgetEntry {
  byteLength: number;
  location: string;
}

export interface ExportPreparationBudgetResult {
  totalBytes: number;
  issues: ExportPreparationIssue[];
}

export function evaluateExportPreparationBudget(
  entries: readonly ExportPreparationBudgetEntry[],
  maximumAssets: number = EXPORT_PREPARATION_MAX_ASSETS,
): ExportPreparationBudgetResult {
  const issues: ExportPreparationIssue[] = [];
  const totalBytes = entries.reduce(
    (total, entry) => total + entry.byteLength,
    0,
  );

  if (entries.length > maximumAssets) {
    issues.push({
      code: 'PREPARATION_BUDGET_EXCEEDED',
      location: '工程素材',
      problem:
        '本次准备需要检查的素材数量超过 ' +
        maximumAssets +
        ' 项上限。',
      nextStep: '减少本次实际使用的素材数量后重新检查。',
    });
  }
  for (const entry of entries) {
    if (entry.byteLength > EXPORT_PREPARATION_MAX_SINGLE_ASSET_BYTES) {
      issues.push({
        code: 'PREPARATION_BUDGET_EXCEEDED',
        location: entry.location,
        problem: '单个素材超过 64 MiB 的准备上限。',
        nextStep: '使用更小的源素材后重新检查。',
      });
    }
  }
  if (totalBytes > EXPORT_PREPARATION_MAX_TOTAL_MEDIA_BYTES) {
    issues.push({
      code: 'PREPARATION_BUDGET_EXCEEDED',
      location: '工程素材',
      problem: '本次实际使用素材超过 256 MiB 的准备上限。',
      nextStep: '降低本次使用素材的总大小后重新检查。',
    });
  }
  return { totalBytes, issues };
}

function addUsage(
  entries: Map<string, ExportPreparationMediaSource>,
  asset: Asset,
  usages: readonly string[],
  optionalExpression = false,
): void {
  const existing = entries.get(asset.id);
  if (existing) {
    if (!optionalExpression) delete existing.optionalExpression;
    for (const usage of usages) {
      if (!existing.usages.includes(usage)) existing.usages.push(usage);
    }
    return;
  }
  entries.set(asset.id, {
    asset,
    usages: [...new Set(usages)],
    ...(optionalExpression ? { optionalExpression: true } : {}),
  });
}

function isSupportedFormalImageAsset(asset: Asset): boolean {
  if (asset.kind !== 'image') return false;
  if (asset.mimeType === 'image/svg+xml') {
    return Boolean(asset.flaGraphicFrame);
  }
  return isFormalExportMimeTypeSupported(asset.mimeType);
}

function referenceLabelsForShot(
  references: readonly AssetReference[],
  project: Project,
  shotIndex: number,
): string[] {
  const shot = project.shots[shotIndex];
  if (!shot) return [];
  const shotPrefix = 'shots[' + shotIndex + ']';
  const activeCharacterIndexes = new Set(
    shot.layers
      .filter((layer) => layer.source.kind === 'character')
      .map((layer) => {
        const source = layer.source;
        if (source.kind !== 'character') return -1;
        return project.characters.findIndex(
          (character) => character.id === source.characterId,
        );
      })
      .filter((index) => index >= 0),
  );

  return references
    .filter((reference) => {
      if (reference.path.startsWith(shotPrefix)) return true;
      const characterIndex = /^characters\[(\d+)\]/u.exec(reference.path);
      return (
        characterIndex !== null &&
        activeCharacterIndexes.has(Number(characterIndex[1]))
      );
    })
    .map((reference) => reference.label);
}

function shotVisualSampleTimes(shot: Project['shots'][number]): number[] {
  const times = new Set<number>([0]);
  for (const event of shot.timelineEvents) {
    // Baked actions can replace the body and reveal the ordinary parts at the end.
    if (event.type === 'character-action') {
      times.add(event.startMs);
      if (event.endMs < shot.durationMs) times.add(event.endMs);
    }
    if (
      event.type === 'expression' ||
      event.type === 'character-skin' ||
      event.type === 'visibility' ||
      event.type === 'mouth-cue' ||
      event.type === 'graphic-frame' ||
      event.type === 'graphic-playback' ||
      event.type === 'character-part-attachment' ||
      event.type === 'mouth-pose'
    ) {
      times.add(event.startMs);
      if (event.type === 'mouth-pose' || event.type === 'graphic-playback') times.add(event.endMs);
    }
  }
  for (const layer of shot.layers) {
    for (const track of layer.controllerTracks ?? []) {
      for (const key of track.keys) {
        if (key.timeMs >= 0 && key.timeMs <= shot.durationMs) {
          times.add(key.timeMs);
        }
      }
    }
  }
  for (const layer of shot.layers) {
    const resolvedLink = resolveLayerAnimationTimeLink(shot, layer);
    if (resolvedLink.status !== 'active' || resolvedLink.outOfShotBounds) continue;
    times.add(resolvedLink.visibleStartMs);
    const lastActiveMs = Math.min(shot.durationMs, resolvedLink.visibleEndMs - 1);
    if (lastActiveMs >= resolvedLink.visibleStartMs) {
      times.add(lastActiveMs);
    }
    if (resolvedLink.visibleEndMs <= shot.durationMs) {
      times.add(resolvedLink.visibleEndMs);
    }
  }
  return [...times].sort((left, right) => left - right);
}

function characterVisibleDuringMouthOpen(
  project: Project,
  shot: Project['shots'][number],
  audioClip: { startMs: number; endMs: number },
  speakerLayerId: string,
  performance?: SpeechPerformance,
  arrangement?: SpeechArrangement,
): boolean {
  const { periodMs, openMs } = speechPerformanceMotion(performance, arrangement);
  const activeEndMs = Math.min(audioClip.endMs, shot.durationMs);
  if (audioClip.startMs >= activeEndMs) return false;
  const stateChangeTimes = [
    ...new Set([
      audioClip.startMs,
      ...shot.timelineEvents
        .filter(
          (event) =>
            event.type === 'visibility' &&
            event.startMs > audioClip.startMs &&
            event.startMs < activeEndMs,
        )
        .map((event) => event.startMs),
    ]),
  ].sort((left, right) => left - right);

  for (let index = 0; index < stateChangeTimes.length; index += 1) {
    const segmentStartMs = stateChangeTimes[index]!;
    const segmentEndMs = stateChangeTimes[index + 1] ?? activeEndMs;
    if (segmentStartMs >= segmentEndMs) continue;
    const visible = evaluatePreparedShotAtTime(prepareShotCached(project, shot), segmentStartMs).layers.some(
      (layer) => layer.id === speakerLayerId && layer.visible,
    );
    if (!visible) continue;

    const phase =
      (segmentStartMs - audioClip.startMs) % periodMs;
    if (phase < openMs) return true;
    const nextOpenStartMs =
      segmentStartMs + (periodMs - phase);
    if (nextOpenStartMs < segmentEndMs) return true;
  }
  return false;
}

function addShotVisualAssets(
  entries: Map<string, ExportPreparationMediaSource>,
  project: Project,
  shot: Project['shots'][number],
  shotIndex: number,
  getAssetReferences: (assetId: string) => readonly AssetReference[],
  outputLayerId?: string,
): void {
  const fallbackUsage = ['镜头“' + shot.name + '”的图像素材'];
  const restResourcesByOccurrence = new Set<string>();
  const outputLayers = outputLayerId ? shot.layers.filter(({ id }) => id === outputLayerId) : shot.layers;
  for (const assetId of listCharacterActionVisualAssetIds(project, { ...shot, layers: outputLayers })) {
    const asset = project.assets.find((candidate) => candidate.id === assetId);
    if (asset?.kind === 'image') addUsage(entries, asset, fallbackUsage);
  }
  const visualTimes = new Set(shotVisualSampleTimes(shot));
  const voices = shot.dialogues.map((dialogue) => ({
    dialogue, voice: resolveDialogueVoice(shot, dialogue, (id) => project.assets.find((asset) => asset.id === id)),
  }));
  // A voice ending can uncover another generated pose already in progress.
  // Its own start/end markers alone do not sample that transition.
  for (const { dialogue, voice } of voices) {
    visualTimes.add((voice ?? dialogue).startMs);
    visualTimes.add((voice ?? dialogue).endMs);
  }
  // Include one representative of each actual opening per authored state.
  const boundaries = [...visualTimes].sort((a, b) => a - b);
  for (const { dialogue, voice } of voices) {
    if (!voice || dialogue.speechSteps?.kind !== 'recording') continue;
    const seen = new Set<string>();
    let next = 0;
    for (const time of speechStepChanges(dialogue, voice)) {
      while (next < boundaries.length && boundaries[next]! <= time) {
        seen.clear();
        next++;
      }
      const value = dialogue.speechSteps.steps[Math.floor(audioClipSourceTimeMs(voice.clip, time) / 40)]!;
      if (!seen.has(value)) visualTimes.add(time);
      seen.add(value);
    }
  }
  for (const timeMs of visualTimes) {
    const evaluatedShot = evaluatePreparedShotAtTime(prepareShotCached(project, shot), timeMs);
    const projected = projectShotMouth(project, shot, evaluatedShot);
    for (const [layerIndex, baseLayer] of evaluatedShot.layers.entries()) {
      const poseLayer = projected.layers[layerIndex];
      const evaluatedLayer = poseLayer?.mouthPose ? poseLayer : baseLayer;
      if (!evaluatedLayer.visible || evaluatedLayer.control || (outputLayerId && evaluatedLayer.id !== outputLayerId)) continue;
      const owner = shot.layers.find(layer => layer.id === evaluatedLayer.id);
      if (owner?.source.kind === 'character' && !restResourcesByOccurrence.has(owner.id)) {
        restResourcesByOccurrence.add(owner.id);
        const character = resolveLayerCharacter(project, owner);
        if (character &&
          (character.mode !== 'adaptive-parts' || character.faceBinding)) {
          for (const { animationId, playback } of listCharacterTalkingSources(character)) {
            if (playback?.restFrame === undefined) continue;
            const rest = resolveTalkingAnimationFace(project, animationId, 'rest', playback);
            const assetIds = rest?.asset.flaGraphic?.resourceAssetIds ?? (rest?.asset.assetId ? [rest.asset.assetId] : []);
            for (const assetId of assetIds) {
              const asset = project.assets.find(candidate => candidate.id === assetId);
              if (asset?.kind === 'image') addUsage(entries, asset, fallbackUsage, true);
            }
          }
        }
      }
      const visual = resolveLayerVisualParts(
        project,
        shot,
        evaluatedLayer,
        timeMs,
      );
      const pose = evaluatedLayer.mouthPose;
      let optionalMouthIds: Set<string> | undefined;
      if (pose?.target.kind === 'mouth' && visual.activeFace?.source === 'mouth') {
        // A missing Graphic dependency restores the whole mouth. Keep any shared
        // artwork that the original mouth or the rest of the actor still uses.
        const mouthIds = new Set(visual.activeFace.mouthResourceAssetIds ?? [visual.activeFace.assetId]);
        const alternatives = new Set(visual.activeFace.compatibleMouthAssetIds);
        for (const id of alternatives) {
          const asset = project.assets.find(candidate => candidate.id === id);
          if (asset?.kind === 'image') addUsage(entries, asset, fallbackUsage, true);
        }
        const partId = `${evaluatedLayer.id}:${pose.target.partId}`;
        const restored = resolveLayerVisualParts(project, shot, evaluatedLayer, timeMs,
          id => mouthIds.has(id) || alternatives.has(id), { collectCandidates: false });
        if (restored.parts.some(part => part.partId === partId && part.visible)) {
          for (const resource of restored.resources.required) mouthIds.delete(resource.assetId);
          optionalMouthIds = mouthIds;
        }
      }
      for (const resource of [
        ...visual.resources.required,
        ...visual.resources.fallback,
      ]) {
        const asset = project.assets.find(
          (candidate) => candidate.id === resource.assetId,
        );
        if (asset?.kind !== 'image') continue;
        const labels = referenceLabelsForShot(
          getAssetReferences(asset.id),
          project,
          shotIndex,
        );
        const face = visual.activeFace;
        addUsage(
          entries, asset, labels.length > 0 ? labels : fallbackUsage,
          optionalMouthIds?.has(asset.id) || Boolean(
            face?.originalPartsFallback &&
            face.currentExpressionAssetId === asset.id &&
            (face.source === 'expression' || face.assetId !== asset.id),
          ),
        );
      }
    }
  }

  for (const { dialogue, voice } of voices) {
    const mouthTiming = voice ??
      (!dialogue.audioClipId && dialogue.audioDurationMode ? dialogue : undefined);
    if (!mouthTiming || isAutomaticSpeechDisabled(dialogue)) continue;
    const speaker = resolveDialogueSpeakerLayer(shot, dialogue);
    if (!speaker || (outputLayerId && speaker.id !== outputLayerId)) continue;
    const character = resolveLayerCharacter(project, speaker);
    if (
      !character ||
      (character.mode === 'adaptive-parts' && !character.faceBinding) ||
      (listCharacterTalkingSources(character).length === 0 && !character.mouthOpenAssetId && !character.mouthOpenVisualSource)
    ) continue;
    for (const { animationId } of voice ? listCharacterTalkingSources(character) : []) {
      const talking = findTalkingAnimation(project, animationId);
      if (!talking) continue;
      for (const assetId of listTalkingAnimationImageIds(talking)) {
        const asset = project.assets.find(candidate => candidate.id === assetId);
        if (asset?.kind === 'image') addUsage(entries, asset, fallbackUsage, true);
      }
    }
    const visibleDuringMouthOpen = !!dialogue.speechSteps || characterVisibleDuringMouthOpen(
      project,
      shot,
      mouthTiming,
      speaker.id,
      dialogue.speechPerformance,
      dialogue.speechArrangement,
    );
    if (!visibleDuringMouthOpen) continue;
    if (character.mouthOpenVisualSource) {
      const resolved = resolveCharacterFaceSource(project, character.mouthOpenVisualSource);
      for (const assetId of resolved.flaGraphic?.resourceAssetIds ?? []) {
        const asset = project.assets.find(candidate => candidate.id === assetId);
        if (asset?.kind === 'image') addUsage(entries, asset, fallbackUsage);
      }
      continue;
    }
    const mouthAsset = project.assets.find(
      (asset) =>
        asset.id === character.mouthOpenAssetId && asset.kind === 'image',
    );
    if (!mouthAsset || mouthAsset.kind !== 'image') continue;
    const labels = referenceLabelsForShot(
      getAssetReferences(mouthAsset.id),
      project,
      shotIndex,
    );
    addUsage(entries, mouthAsset, labels.length > 0 ? labels : fallbackUsage);
  }
}

/**
 * Enumerates the image resources selected by the formal evaluator across the
 * shot's visual state changes. Preview-only alternate-expression preloads are
 * excluded; audio-bound Mouth assets are included when the shot can use them.
 */
export type ExportMediaAdvisory = { kind: 'empty-part' | 'filter'; shotId: string; location: string };

function addShotAnimationMedia(
  entries: Map<string, ExportPreparationMediaSource>,
  project: Project,
  shot: Project['shots'][number],
  shotIndex: number,
  getAssetReferences: (assetId: string) => readonly AssetReference[],
  outputLayerId?: string,
  onAdvisory?: (issue: ExportMediaAdvisory) => void,
): void {
  const sampleTimes = new Set(shotVisualSampleTimes(shot));
  for (const layer of shot.layers) {
    const layerStartTimeMs = layer.startTimeMs;
    if (
      (layer.source.kind === 'animation' || layer.source.kind === 'character') &&
      layerStartTimeMs !== undefined &&
      Number.isFinite(layerStartTimeMs) &&
      layerStartTimeMs >= 0 &&
      layerStartTimeMs < shot.durationMs
    ) {
      sampleTimes.add(layerStartTimeMs);
    }
  }
  const fullAnimationIds = new Set<string>();
  const resourceIdsByAnimation = new Map<string, Set<string>>();
  const ensureAnimationResources = (animationId: string): Set<string> => {
    let bucket = resourceIdsByAnimation.get(animationId);
    if (!bucket) {
      bucket = new Set<string>();
      resourceIdsByAnimation.set(animationId, bucket);
    }
    return bucket;
  };
  for (const timeMs of [...sampleTimes].sort((left, right) => left - right)) {
    const evaluatedShot = evaluatePreparedShotAtTime(prepareShotCached(project, shot), timeMs);
    for (const evaluatedLayer of evaluatedShot.layers) {
      if (!evaluatedLayer.visible || (outputLayerId && evaluatedLayer.id !== outputLayerId)) continue;
      const layer = shot.layers.find((candidate) => candidate.id === evaluatedLayer.id);
      const layerSource = layer?.source;
      if (layerSource?.kind === 'animation') {
        fullAnimationIds.add(layerSource.animationId);
      } else if (layer?.source.kind === 'character') {
        const character = resolveLayerCharacter(project, layer, evaluatedLayer.activeSkinId);
        if (character?.mode === 'adaptive-parts') {
          const activeAttachments = evaluatedLayer.characterPartAttachments ?? [];
          const protectedParts = layer?.characterPartOverrides || activeAttachments.length
            ? characterBoneProtectedPartIds(character) : undefined;
          const overrideSources = Object.entries(layer?.characterPartOverrides ?? {}).flatMap(([partId, entry]) =>
            entry.visual && !protectedParts?.has(partId) ? [entry.visual.source] : []);
          const attachmentSources = activeAttachments.flatMap(({ partId, attachment }) =>
            attachment.kind === 'source' && !protectedParts?.has(partId) ? [attachment.visual.source] : []);
          const formalParts = layer.shotMotion?.adaptiveBasis
            ? layer.shotMotion.adaptiveBasis.parts.filter(part => part.visible).map(part => part.visualSource)
            : character.parts.filter(part => part.visible).map(resolveCharacterPartVisualSource);
          for (const visualSource of [...formalParts, ...overrideSources, ...attachmentSources]) {
            if (visualSource.kind === 'fla-graphic') {
              if (!visualSource.nodePath) {
                if (!visualSource.regionRef && !visualSource.regionVector) {
                  fullAnimationIds.add(visualSource.animationId);
                }
                continue;
              }
              const definition = project.animations.find(
                (candidate) => candidate.id === visualSource.animationId,
              );
              if (
                !definition ||
                !('kind' in definition) ||
                definition.kind !== 'fla-graphic'
              ) {
                continue;
              }
              const flaGraphic = definition as FlaGraphicDefinition;
              const evaluated = evaluateFlaGraphicVisual({
                definition: flaGraphic,
                frameOrdinal: visualSource.poseFrameOrdinal ?? 0,
                mode: 'instance',
                instanceTransformOverrides:
                  visualSource.instanceTransformOverrides,
              });
              if (!evaluated) continue;
              const subtree = selectFlaGraphicSubtreeVisual(
                evaluated,
                visualSource.nodePath,
                visualSource.regionVector || visualSource.regionRef
                  ? {
                      ...(visualSource.regionRef
                        ? { regionRef: visualSource.regionRef }
                        : {}),
                      ...(visualSource.regionVector
                        ? { regionVector: visualSource.regionVector }
                        : {}),
                    }
                  : undefined,
              );
              if (subtree.layers?.length === 0) onAdvisory?.({ kind: 'empty-part', shotId: shot.id,
                location: shot.name + ' · ' + layer.name });
              const bucket = ensureAnimationResources(flaGraphic.id);
              for (const assetId of subtree.resourceAssetIds) {
                bucket.add(assetId);
              }
            }
          }
        }
      }
    }
  }

  for (const animationId of fullAnimationIds) {
    const animation = project.animations.find((candidate) => candidate.id === animationId);
    if (!animation) continue;
    const resourceIds = ensureAnimationResources(animation.id);
    if (!('kind' in animation) || animation.kind !== 'fla-graphic') {
      for (const frame of animation.frames) {
        if (frame.assetId) resourceIds.add(frame.assetId);
      }
      continue;
    }
    const definition = animation as FlaGraphicDefinition;
    const collectNodeResources = (nodes: readonly FlaGraphicStructureNode[]): void => {
      for (const node of nodes) {
        if (node.type === 'bitmap' && node.assetId) resourceIds.add(node.assetId);
        if (node.type === 'opaque' && node.opaqueKind === 'filter') {
          onAdvisory?.({ kind: 'filter', shotId: shot.id, location: shot.name + ' · ' + animation.name });
        }
        if (
          node.type === 'opaque' &&
          node.fallbackAssetId &&
          node.fallbackScope &&
          node.fallbackViewBox
        ) {
          resourceIds.add(node.fallbackAssetId);
        }
        if (node.type === 'group') {
          collectNodeResources(node.children);
        } else if (node.type === 'symbol') {
          collectNodeResources(resolveFlaGraphicSymbolChildren(node, definition.structure));
        }
      }
    };
    for (const frame of definition.frames) {
      // A held exposure cell renders its authored keyframe's content, so its
      // resources must be prepared too.
      const structureFrame = definition.structure
        ? resolveFlaGraphicStructureFrame(definition.structure, frame.ordinal)?.frame
        : undefined;
      if (structureFrame) {
        for (const layer of structureFrame.layers) collectNodeResources(layer.nodes);
      } else if (frame.assetId) {
        resourceIds.add(frame.assetId);
      }
    }
  }

  for (const [animationId, resourceIds] of resourceIdsByAnimation) {
    const animation = project.animations.find((candidate) => candidate.id === animationId);
    if (!animation) continue;
    for (const assetId of resourceIds) {
      const asset = project.assets.find(
        (candidate) => candidate.id === assetId && candidate.kind === 'image',
      );
      if (!asset || asset.kind !== 'image') continue;
      const labels = referenceLabelsForShot(
        getAssetReferences(asset.id),
        project,
        shotIndex,
      );
      addUsage(
        entries,
        asset,
        labels.length > 0
          ? labels
          : ['镜头“' + shot.name + '”的动画“' + animation.name + '”素材'],
      );
    }
  }
}

function shotAudioGroups(project: Project): ExportAudioGroup[] {
  return project.shots.map(shot => ({ label: '镜头“' + shot.name + '”', startMs: 0, endMs: shot.durationMs,
    clips: resolveCompositionAudioClips(project, shot) }));
}

export function collectExportPreparationMedia(
  project: Project,
  outputLayerId?: string,
  onAdvisory?: (issue: ExportMediaAdvisory) => void,
  audioGroups?: readonly ExportAudioGroup[],
): ExportPreparationMediaSource[] {
  const entries = new Map<string, ExportPreparationMediaSource>();
  // Usage labels are needed only for actual Character/FLA dependencies.
  // Do not traverse the selected Shot and the rest of the definitions for
  // every unrelated asset in the Project catalog on a single-frame capture.
  const labelsByAssetId = new Map<string, readonly AssetReference[]>();
  const getAssetReferences = (assetId: string): readonly AssetReference[] => {
    const cached = labelsByAssetId.get(assetId);
    if (cached) return cached;
    const references = scanAssetReferences(project, assetId);
    labelsByAssetId.set(assetId, references);
    return references;
  };

  const descendants = reachableCompositionShots(project, project.shots, outputLayerId, true);
  [...project.shots, ...descendants].forEach((shot, shotIndex) => {
    const isolatedLayer = shotIndex < project.shots.length ? outputLayerId : undefined;
    addShotVisualAssets(
      entries,
      project,
      shot,
      shotIndex,
      getAssetReferences,
      isolatedLayer,
    );
    addShotAnimationMedia(
      entries,
      project,
      shot,
      shotIndex,
      getAssetReferences,
      isolatedLayer,
      onAdvisory,
    );

    shot.layers.forEach((layer) => {
      if (isolatedLayer && layer.id !== isolatedLayer) return;
      if (layer.source.kind !== 'video') return;
      const videoAssetId = layer.source.assetId;
      const asset = project.assets.find(
        (candidate) => candidate.id === videoAssetId && candidate.kind === 'video',
      );
      if (!asset) return;
      addUsage(entries, asset, ['镜头“' + shot.name + '”的视频图层“' + layer.name + '”']);
    });

  });

  for (const group of audioGroups ?? shotAudioGroups(project)) {
    for (const clip of group.clips) {
      if (outputLayerId && clip.instancePath && clip.instancePath[0]?.layerId !== outputLayerId) continue;
      const asset = project.assets.find(candidate => candidate.id === clip.assetId);
      if (asset) addUsage(entries, asset, [group.label + '的音频片段“' + clip.name + '”']);
    }
  }

  return [...entries.values()];
}

function issue(
  location: string,
  problem: string,
  nextStep: string,
): ExportPreparationIssue {
  return {
    code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
    location,
    problem,
    nextStep,
  };
}

interface GraphicSelection {
  scope?: { startMs: number; endMs: number; spans: readonly EditorialSpan[] };
  outputLayerId?: string;
}

// Ownership references include parked takes, unused character actions and
// retained events. Only the evaluator knows which visual a selected Shot uses.
export function missingGraphicUses(project: Project, animationId: string, selection?: GraphicSelection, instanceId?: string): string[] {
  return selectedGraphicUses(project, selection, { animationId, instanceId });
}

function selectedGraphicUses(project: Project, selection: GraphicSelection | undefined,
  target: { animationId: string; instanceId?: string } | { missingParts: Map<string, Set<string>> }) {
  const uses = new Set<string>();
  const scope = selection?.scope;
  const nested = reachableCompositionShots(project, project.shots, selection?.outputLayerId, true);
  for (const [index, shot] of [...project.shots, ...nested].entries()) {
    const span = scope?.spans[index];
    const { sourceInMs, sourceOutMs } = span && scope
      ? editorialSourceLimits(span, scope.startMs, scope.endMs) : { sourceInMs: 0, sourceOutMs: shot.durationMs };
    const times = new Set([sourceInMs, ...shotVisualSampleTimes(shot)]);
    for (const layer of shot.layers) times.add(layer.startTimeMs ?? 0);
    for (const dialogue of shot.dialogues) {
      const voice = resolveDialogueVoice(shot, dialogue, id => project.assets.find(row => row.id === id));
      times.add((voice ?? dialogue).startMs);
      times.add((voice ?? dialogue).endMs);
      if (voice && dialogue.speechSteps?.kind === 'recording')
        for (const time of speechStepChanges(dialogue, voice)) times.add(time);
    }
    for (const time of times) {
      if (time < sourceInMs || time >= sourceOutMs) continue;
      const evaluated = projectShotMouth(project, shot, evaluatePreparedShotAtTime(prepareShotCached(project, shot), time));
      for (const layer of evaluated.layers) {
        if (!layer.visible || layer.control ||
            (index < project.shots.length && selection?.outputLayerId && layer.id !== selection.outputLayerId)) continue;
        const owner = shot.layers.find(row => row.id === layer.id);
        if (!owner) continue;
        if ('missingParts' in target) {
          if (owner.source.kind !== 'character') continue;
          const characterId = owner.source.characterId;
          const character = project.characters.find(row => row.id === characterId);
          if (character?.mode !== 'adaptive-parts') continue;
          for (const part of resolveLayerVisualParts(project, shot, layer, time, undefined, { collectCandidates: false }).parts) {
            const source = part.source;
            if (part.visible === false || source.kind !== 'adaptive-part-fla-graphic' || !source.missingTransform) continue;
            const locations = target.missingParts.get(source.missingTransform) ?? new Set<string>();
            const name = character.parts.find(row => row.partId === source.characterPartId)?.displayName;
            locations.add('镜头“' + shot.name + '” · ' + owner.name + ' · 角色“' + character.name + '” · ' + (name ?? source.characterPartId));
            target.missingParts.set(source.missingTransform, locations);
          }
          continue;
        }
        const { animationId, instanceId } = target;
        if (instanceId && owner.id !== instanceId) continue;
        const direct = owner.source.kind === 'animation' && owner.source.animationId === animationId;
        if (direct || layer.characterAction?.animationId === animationId ||
            owner.particleEmitter?.appearance?.kind === 'graphic' && owner.particleEmitter.appearance.animationId === animationId ||
            resolveLayerVisualParts(project, shot, layer, time, undefined, { collectCandidates: false }).parts.some(part =>
              part.visible !== false && 'animationId' in part.source && part.source.animationId === animationId)) {
          uses.add('镜头“' + shot.name + '” · ' + owner.name);
        }
      }
    }
  }
  return [...uses];
}

export function missingGraphicOverrides(project: Project, selection?: GraphicSelection): { location: string; sha256: string }[] {
  const issues: { location: string; sha256: string }[] = [];
  const check = (files: { sha256: string }[] | undefined, animationId: string, layerId?: string) => {
    if (!files) return;
    const impacts = missingGraphicUses(project, animationId, selection, layerId);
    if (impacts.length) for (const file of files) issues.push({ location: impacts.join('、'), sha256: file.sha256 });
  };
  for (const animation of project.animations) {
    if ('missingOverrideFiles' in animation) check(animation.missingOverrideFiles, animation.id);
  }
  const shots = [...project.shots, ...reachableCompositionShots(project, project.shots, selection?.outputLayerId, true)];
  const unresolved = (source?: import('./models/character').CharacterPartVisualSource) =>
    source?.kind === 'fla-graphic' && source.missingOverrideFiles;
  if (project.characters.some(actor => actor.mode === 'adaptive-parts' && actor.parts.some(part => unresolved(part.visualSource))) ||
      shots.some(shot => shot.layers.some(layer => layer.shotMotion?.adaptiveBasis?.parts.some(part => unresolved(part.visualSource)) ||
        Object.values(layer.characterPartOverrides ?? {}).some(part => unresolved(part.visual?.source))) ||
        shot.timelineEvents.some(event => event.type === 'character-part-attachment' && event.attachment.kind === 'source' &&
          unresolved(event.attachment.visual.source)))) {
    const missingParts = new Map<string, Set<string>>();
    selectedGraphicUses(project, selection, { missingParts });
    for (const [sha256, locations] of missingParts) issues.push({ sha256, location: [...locations].join('、') });
  }
  for (const shot of shots) {
    for (const layer of shot.layers) {
      const source = layer.source;
      if (source.kind === 'animation') check(layer.missingOverrideFiles, source.animationId, layer.id);
    }
  }
  return issues;
}

/**
 * DL-04 adds whole-Project Shot sequencing to the formal export slice.
 * Project and reference validation runs before this support check; audio is
 * frozen with the other selected media before Main builds a mix plan.
 */
export function evaluateExportPreparationSupport(
  project: Project,
  cameraMode: ExportPreparationCameraMode,
  options?: GraphicSelection & { imagesOnly: boolean; workbench?: boolean; audioGroups?: readonly ExportAudioGroup[]; audioOnly?: boolean },
): ExportPreparationIssue[] {
  const issues: ExportPreparationIssue[] = [];
  if (project.shots.length === 0) {
    issues.push({
      code: 'INVALID_PROJECT',
      location: '工程',
      problem: '工程中没有可导出的镜头。',
      nextStep: '添加一个镜头后重新检查。',
    });
    return issues;
  }

  if (!options?.workbench && project.shots.length > EXPORT_PREPARATION_SUPPORT_PROFILE.shotCount.maximum) {
    issues.push(
      issue(
        '\u9879\u76ee',
        '\u6b63\u5f0f\u5bfc\u51fa\u6700\u591a\u652f\u6301 ' + EXPORT_PREPARATION_SUPPORT_PROFILE.shotCount.maximum + ' \u4e2a\u955c\u5934\u3002',
        '\u8bf7\u51cf\u5c11\u955c\u5934\u6570\u91cf\u540e\u91cd\u65b0\u5bfc\u51fa\u3002',
      ),
    );
  }
  if (
    !options?.audioOnly && !EXPORT_PREPARATION_SUPPORT_PROFILE.cameraModes.includes(cameraMode)
  ) {
    issues.push(
      issue(
        '工程构图',
        '当前导出切片不支持所选运镜模式。',
        '切换到受支持的构图模式后重新检查。',
      ),
    );
  }

  if (!options?.audioOnly) {
    for (const missing of missingGraphicOverrides(project, options))
      issues.push(issue(missing.location, '缺少元件覆写。', '从有效副本补回 structures/' + missing.sha256 + '.json 后重开工程。'));
    for (const animation of project.animations) {
      if (!('missingStructureFile' in animation) || !animation.missingStructureFile) continue;
      const impacts = missingGraphicUses(project, animation.id, options);
      if (impacts.length) issues.push(issue(impacts.join('、'), '缺少元件结构：“' + animation.name + '”。',
        '从有效副本补回 structures/' + animation.missingStructureFile.sha256 + '.json 后重开工程。'));
    }
  }
  if (!options?.audioOnly) project.shots.forEach((shot) => {
    const location = '镜头“' + shot.name + '”';
    if (shot.backgroundLayerId === null && !options?.imagesOnly && !options?.workbench) {
      issues.push(
        issue(
          location,
          '当前导出切片需要可见的图像背景。',
          '为镜头指定并显示图像背景后重新检查。',
        ),
      );
    } else if (shot.backgroundLayerId !== null) {
      const background = shot.layers.find(
        (layer) => layer.id === shot.backgroundLayerId,
      );
      const backgroundSource = background?.source;
      const backgroundAsset =
        backgroundSource?.kind === 'asset'
          ? project.assets.find((asset) => asset.id === backgroundSource.assetId)
          : undefined;
      const backgroundDimensions = background
        ? resolveBackgroundVisualDimensions(project, background)
        : null;
      if (!background || !backgroundDimensions) {
        issues.push({
          code: 'INVALID_PROJECT',
          location,
          problem: '镜头引用的背景图层或背景视觉源无效。',
          nextStep: '修复镜头的背景图层引用后重新检查。',
        });
      } else if (!background.visible && !options?.imagesOnly && !options?.workbench) {
        issues.push(
          issue(
            location,
            '当前导出切片需要可见的图像背景。',
            '显示镜头的图像背景后重新检查。',
          ),
        );
      } else if (
        background?.visible && backgroundAsset?.kind === 'image' &&
        !isSupportedFormalImageAsset(backgroundAsset)
      ) {
        issues.push(
          issue(
            location,
            '当前正式导出不支持这张背景图的文件格式。',
            '将背景图转换为 PNG 或 JPEG 后重新检查。',
          ),
        );
      }
    }
  });

  if (options?.imagesOnly) return issues;
  for (const group of options?.audioGroups ?? shotAudioGroups(project)) {
    group.clips.forEach((clip) => {
      const clipLocation = group.label + '的音频片段“' + clip.name + '”';
      const asset = project.assets.find(
        (candidate) => candidate.id === clip.assetId,
      );
      if (!asset || asset.kind !== 'audio') {
        issues.push({
          code: 'INVALID_PROJECT',
          location: clipLocation,
          problem: '音频片段没有引用有效的音频素材。',
          nextStep: '修复音频素材引用后再导出。',
        });
        return;
      }
      if (clip.startMs >= clip.endMs || clip.endMs > group.endMs - group.startMs) {
        issues.push({
          code: 'INVALID_PROJECT',
          location: clipLocation,
          problem: '音频片段的时间范围必须为正数且位于镜头时长内。',
          nextStep: '调整片段起止时间，使其位于镜头时长内。',
        });
      }
      const requestedSourceEndMs =
        clip.sourceEndMs ?? clip.offsetMs + (clip.endMs - clip.startMs);
      if (
        !Number.isSafeInteger(clip.offsetMs) ||
        !Number.isSafeInteger(clip.startMs) ||
        !Number.isSafeInteger(clip.endMs) ||
        !Number.isSafeInteger(requestedSourceEndMs) ||
        asset.durationMs === undefined ||
        requestedSourceEndMs > asset.durationMs
      ) {
        issues.push({
          code: 'INVALID_PROJECT',
          location: clipLocation,
          problem: '音频片段的源区间不可用或超出素材时长。',
          nextStep: '修复音频源偏移或片段长度后再导出。',
        });
      }
      try {
        audioClipGain(clip.volume);
      } catch {
        issues.push({
          code: 'INVALID_PROJECT',
          location: clipLocation,
          problem: '音频片段音量必须是 0 到 2 之间的有限值。',
          nextStep: '将片段音量调整到 0 到 2 之间。',
        });
      }
      if (!isFormalExportMimeTypeSupported(asset.mimeType)) {
        issues.push({
          code: 'UNSUPPORTED_IN_CURRENT_EXPORT_SLICE',
          location: clipLocation,
          problem: '当前导出切片支持 MP3 和 WAV 音频素材。',
          nextStep: '使用 MP3 或 WAV 音频素材后再导出。',
        });
      }
    });
  }

  return issues;
}
