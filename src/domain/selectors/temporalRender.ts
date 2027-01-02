import { isAutomaticSpeechDisabled, speechPerformanceMotion } from '../models/speechPerformance';
import { resolveLayerCharacter } from './layerCharacterAppearance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { applyLayerParenting, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type {
  EvaluatedHeadGroupTransform,
  EvaluatedLayer,
  EvaluatedShot,
} from '../evaluate-shot-at-time';
import { audioClipSourceTimeMs } from '../audio-contract';
import { resolveMouthPoseEvent } from '../services/mouthPoses';
import { isMouthOccludedByReviewMark } from '../services/MouthPoseRuleService';
import { compatibleMouthOpenings, independentMouthPair, isCharacterTalkingSourceAvailable, listCharacterTalkingSources, resolveCharacterFaceSourceOrNull, resolveCharacterTalkingFace } from './characterFaceSource';
import type { AudioClip, CharacterPartVisualSource, FlaGraphicDefinition, ImageAsset, Layer, Project, Shot } from '../models';
import { selectDialoguePerformanceBySpeakerLayer } from './dialogue-speaker';
import { isFlaGraphicDefinition } from '../models/animation';
import { evaluateFlaGraphicVisual } from '../evaluate-fla-graphic';
import { selectFlaGraphicSubtreeVisual } from '../fla-graphic-subtree';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveCharacterPartAttachmentsAtTime, resolveCharacterPartInstanceBaseSource } from '../character-part-instance';
import type { CharacterPartAttachmentEvent } from '../models/timeline-event';
import { parseFlaVideoFrameAssetKey } from '../../shared/fla-video-clock';
import {
  evaluateLayerPreTrackState,
  evaluateShotAtTime,
  resolveEffectiveMouthCue,
  hasFlaGraphicTemporalPlayback,
  resolveAnimationPlaybackFrameState,
} from '../evaluate-shot-at-time';
import {
  resolveLayerVisualParts,
  type VisualResourceReference,
} from './visualParts';
import type { DialogueSilence } from '../../shared/dialogue-silence';

export const MOUTH_FLAP_PERIOD_MS = 320;
export const MOUTH_OPEN_MS = 160;
export const TALKING_HEAD_BOB_AMPLITUDE_PX = 4;
export const TALKING_HEAD_FREQUENCY_HZ = 2;
export const TALKING_HEAD_EDGE_ENVELOPE_MS = 120;

/** Images needed by every referenced Character action frame in one Shot. */
export function listCharacterActionVisualAssetIds(project: Project, shot: Shot): string[] {
  const assetIds = new Set<string>();
  for (const event of shot.timelineEvents) {
    if (event.type !== 'character-action') continue;
    const layer = shot.layers.find((candidate) => candidate.id === event.layerId);
    const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const character = project.characters.find((candidate) => candidate.id === characterId);
    const action = character?.actions?.find((candidate) => candidate.id === event.actionId);
    const animation = action && 'animationId' in action
      ? project.animations.find((candidate) => candidate.id === action.animationId)
      : undefined;
    if (!animation) continue;
    for (const frame of animation.frames) {
      if (frame.assetId) assetIds.add(frame.assetId);
    }
    if (isFlaGraphicDefinition(animation)) {
      for (const frame of animation.frames) {
        const visual = evaluateFlaGraphicVisual({
          definition: animation,
          frameOrdinal: frame.ordinal,
          mode: 'instance',
          internalTimeMs: frame.startMs,
        });
        for (const assetId of visual?.resourceAssetIds ?? []) assetIds.add(assetId);
      }
    }
  }
  return [...assetIds];
}

const IDENTITY_HEAD_GROUP_TRANSFORM = {
  translateX: 0,
  translateY: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
} as const;

function smoothStep(progress: number): number {
  const amount = Math.min(1, Math.max(0, progress));
  return amount * amount * (3 - 2 * amount);
}

/** Pure requested-time V1 motion; elapsed time is local to one Dialogue. */
export function resolveTalkingHeadMotionTransform(
  elapsedMs: number,
  dialogueDurationMs: number,
  intensityPercent = 100,
): EvaluatedHeadGroupTransform {
  if (
    !Number.isFinite(elapsedMs) ||
    !Number.isFinite(dialogueDurationMs) ||
    intensityPercent === 0 ||
    elapsedMs <= 0 ||
    dialogueDurationMs <= 0 ||
    elapsedMs >= dialogueDurationMs
  ) {
    return { ...IDENTITY_HEAD_GROUP_TRANSFORM };
  }

  const periodMs = 1_000 / TALKING_HEAD_FREQUENCY_HZ;
  const phase = 2 * Math.PI * ((elapsedMs % periodMs) / periodMs);
  const envelope = Math.min(
    smoothStep(elapsedMs / TALKING_HEAD_EDGE_ENVELOPE_MS),
    smoothStep(
      (dialogueDurationMs - elapsedMs) / TALKING_HEAD_EDGE_ENVELOPE_MS,
    ),
  );
  // Start each Dialogue from neutral toward the frozen upper-left endpoint,
  // then return through neutral toward the lower-right endpoint.
  const rawMotion = -Math.sin(phase) * envelope;
  const motion = Math.abs(rawMotion) < 1e-12 ? 0 : rawMotion;
  const offset =
    TALKING_HEAD_BOB_AMPLITUDE_PX * (intensityPercent / 100) * motion;
  return {
    translateX: offset,
    translateY: offset,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
  };
}

function partEventsByLayer(shot: Shot): ReadonlyMap<string, CharacterPartAttachmentEvent[]> {
  const grouped = new Map<string, CharacterPartAttachmentEvent[]>();
  for (const event of shot.timelineEvents) {
    if (event.type !== 'character-part-attachment') continue;
    const bucket = grouped.get(event.layerId);
    if (bucket) bucket.push(event);
    else grouped.set(event.layerId, [event]);
  }
  return grouped;
}

function* characterPartReplacementSources(
  project: Project, layer: Layer, events: readonly CharacterPartAttachmentEvent[] = [], timeMs?: number,
): Iterable<CharacterPartVisualSource> {
  if (layer.source.kind !== 'character' || (!layer.characterPartOverrides && !events.length)) return;
  const owner = layer.source.characterId;
  const character = project.characters.find(entry => entry.id === owner);
  if (character?.mode !== 'adaptive-parts') return;
  const protectedParts = characterBoneProtectedPartIds(character);
  const bases = layer.characterPartOverrides ?? {};
  if (timeMs === undefined) {
    for (const [partId, override] of Object.entries(bases)) {
      if (override.visual && !protectedParts.has(partId)) yield override.visual.source;
    }
    for (const event of events) {
      if (event.attachment.kind === 'source' && !protectedParts.has(event.partId)) yield event.attachment.visual.source;
    }
    return;
  }
  const active = resolveCharacterPartAttachmentsAtTime(events, layer.id, timeMs);
  for (const partId of new Set([...Object.keys(bases), ...active.keys()])) {
    if (protectedParts.has(partId)) continue;
    const event = active.get(partId);
    if (!bases[partId]?.visual && event?.attachment.kind !== 'source') continue;
    const { visual } = resolveCharacterPartInstanceVisualSelection(project, layer, character, partId, event);
    const source = visual?.source ?? resolveCharacterPartInstanceBaseSource(layer, character, partId);
    if (source) yield source;
  }
}

function partGraphicResourceIds(
  definition: FlaGraphicDefinition,
  source: Extract<CharacterPartVisualSource, { kind: 'fla-graphic' }>,
  frameOrdinal: number,
  internalTimeMs?: number,
): readonly string[] {
  const visual = evaluateFlaGraphicVisual({
    definition, frameOrdinal, mode: 'instance',
    ...(internalTimeMs === undefined ? {} : { internalTimeMs }),
    instanceTransformOverrides: source.instanceTransformOverrides,
  });
  if (!visual) return [];
  const scoped = source.nodePath
    ? selectFlaGraphicSubtreeVisual(visual, source.nodePath, { regionRef: source.regionRef, regionVector: source.regionVector })
    : visual;
  return scoped.resourceAssetIds;
}

function syntheticGraphicVideoAsset(project: Project, assetId: string): ImageAsset | null {
  const frame = parseFlaVideoFrameAssetKey(assetId);
  if (!frame) return null;
  const video = project.assets.find(candidate => candidate.id === frame.assetId);
  if (video?.kind !== 'video') return null;
  return {
    id: assetId, kind: 'image', name: video.name, relativePath: video.relativePath,
    mimeType: 'image/png', ...(video.sha256 ? { sha256: video.sha256 } : {}),
    width: video.width, height: video.height, usage: 'uncategorized', keywords: [],
  };
}

/**
 * Lists the image assets a single Shot may display over time.
 *
 * This is deliberately scoped to the current Shot. Base layer images, every
 * expression used by its character layers, and valid mouth-open images are
 * all included without turning the rule into a whole-project preload.
 */
export function listShotRuntimeImageAssets(
  project: Project,
  shot: Shot,
): ImageAsset[] {
  const assets = new Map<string, ImageAsset>();
  const ownerByLayer = new Map(shot.layers.flatMap(({ id, source }) =>
    source.kind === 'character' ? [[id, source.characterId] as const] : []));
  const characterIds = new Set(ownerByLayer.values());
  const eventsByCharacter = new Map<string, Map<string, boolean>>();
  for (const event of shot.timelineEvents) {
    if (event.type !== 'mouth-pose') continue;
    const owner = ownerByLayer.get(event.layerId);
    if (!owner) continue;
    const poses = eventsByCharacter.get(owner) ?? new Map<string, boolean>();
    poses.set(event.poseId, poses.get(event.poseId) === true || event.origin === 'manual');
    eventsByCharacter.set(owner, poses);
  }
  const assetIndex = new Map(project.assets.map((asset) => [asset.id, asset]));
  const addImage = (assetId: string): void => {
    const asset = assetIndex.get(assetId);
    if (asset?.kind === 'image') assets.set(asset.id, asset);
    else {
      const synthetic = syntheticGraphicVideoAsset(project, assetId);
      if (synthetic) assets.set(assetId, synthetic);
    }
  };
  // A baked action on the first frame can hide a normal Character Part.
  // Its replacement still needs to be ready when that action ends.
  const attachmentEvents = partEventsByLayer(shot);
  for (const layer of shot.layers) {
    for (const source of characterPartReplacementSources(project, layer, attachmentEvents.get(layer.id))) {
      if (source.kind === 'image') {
        addImage(source.assetId);
        continue;
      }
      const definition = project.animations.find(entry => entry.id === source.animationId);
      if (!definition || !isFlaGraphicDefinition(definition)) continue;
      const ordinal = source.poseFrameOrdinal ?? definition.frames[0]?.ordinal ?? 0;
      for (const frame of definition.frames) {
        if (source.nodePath && frame.ordinal !== ordinal) continue;
        for (const assetId of partGraphicResourceIds(
          definition, source, frame.ordinal, source.nodePath ? undefined : frame.startMs,
        )) addImage(assetId);
      }
    }
  }
  for (const assetId of listCharacterActionVisualAssetIds(project, shot)) {
    addImage(assetId);
  }
  for (const character of project.characters) {
    const set = character.mouthPoseSet;
    if (!characterIds.has(character.id) || !set) continue;
    const events = eventsByCharacter.get(character.id);
    const openId = independentMouthPair(character)?.open.id;
    const stepped = shot.dialogues.some(line => line.characterId === character.id && line.speechSteps);
    for (const pose of set.poses) {
      const used = set.driveMode === 'mouth-poses'
        ? pose.id === set.restPoseId || pose.id === openId || events?.has(pose.id) ||
          stepped && (pose.id === set.analyzerMapping.open || pose.id === set.analyzerMapping.wide)
        : events?.get(pose.id) === true;
      if (!used) continue;
      for (const option of [pose, ...compatibleMouthOpenings(character, pose)]) {
        const face = resolveCharacterFaceSourceOrNull(project, option.source);
        const resourceIds = face?.flaGraphic?.resourceAssetIds ?? (face?.assetId ? [face.assetId] : []);
        resourceIds.forEach(addImage);
      }
    }
  }
  const evaluated = evaluateShotAtTime(shot, 0, project);
  for (const layer of evaluated.layers) {
    const visual = resolveLayerVisualParts(project, shot, layer);
    const resources: VisualResourceReference[] = [
      ...visual.resources.required,
      ...visual.resources.candidates,
      ...visual.resources.fallback,
    ];
    if (layer.characterAction) {
      // A shot starting on an action still needs the ordinary character when it ends.
      const ordinary = resolveLayerVisualParts(project, shot, {
        ...layer, characterAction: undefined, animationFrame: undefined,
      });
      resources.push(...ordinary.resources.required, ...ordinary.resources.candidates, ...ordinary.resources.fallback);
    }
    for (const resource of resources) {
      const asset = assetIndex.get(resource.assetId);
      if (asset?.kind === 'image') {
        assets.set(asset.id, asset);
        continue;
      }
      const videoFrame = parseFlaVideoFrameAssetKey(resource.assetId);
      if (videoFrame) {
        const videoAsset = assetIndex.get(videoFrame.assetId);
        if (videoAsset?.kind === 'video') {
          assets.set(resource.assetId, {
            id: resource.assetId,
            kind: 'image',
            name: videoAsset.name,
            relativePath: videoAsset.relativePath,
            mimeType: 'image/png',
            ...(videoAsset.sha256 ? { sha256: videoAsset.sha256 } : {}),
            width: videoAsset.width,
            height: videoAsset.height,
            usage: 'uncategorized',
            keywords: [],
          });
        }
      }
    }
  }

  return [...assets.values()];
}

/** The Graphic and Video frame assets actually needed at the editor's current scrub position. */
export function listShotGraphicImageAssetsAtTime(project: Project, shot: Shot, timeMs: number): ImageAsset[] {
  const graphics = new Map(project.animations.filter(isFlaGraphicDefinition).map((entry) => [entry.id, entry]));
  const needed = new Set<string>();
  const syntheticVideoFrames = new Map<string, ImageAsset>();
  const addFrameResource = (assetId: string): void => {
    const synthetic = syntheticGraphicVideoAsset(project, assetId);
    if (synthetic) syntheticVideoFrames.set(assetId, synthetic);
    else needed.add(assetId);
  };
  const attachmentEvents = partEventsByLayer(shot);
  const shotTimeMs = Math.max(0, Math.min(Math.round(timeMs), shot.durationMs));
  for (const layer of shot.layers) {
    if (layer.source.kind === 'character') {
      for (const source of characterPartReplacementSources(project, layer, attachmentEvents.get(layer.id), shotTimeMs)) {
        if (source.kind !== 'fla-graphic') continue;
        const definition = graphics.get(source.animationId);
        if (!definition) continue;
        const playback = !source.nodePath && hasFlaGraphicTemporalPlayback(definition)
          ? resolveAnimationPlaybackFrameState(
              definition, layer.startTimeMs ?? 0, 0, { mode: 'loop', endBehavior: 'hold' },
              shotTimeMs,
            )
          : null;
        const ordinal = source.nodePath
          ? source.poseFrameOrdinal ?? definition.frames[0]?.ordinal ?? 0
          : playback?.frame.ordinal ?? definition.frames[0]?.ordinal ?? 0;
        for (const id of partGraphicResourceIds(definition, source, ordinal, playback?.internalTimeMs)) addFrameResource(id);
      }
      continue;
    }
    if (layer.source.kind === 'video') {
      const evaluated = evaluateLayerPreTrackState(shot, layer, timeMs, project);
      if (!evaluated.visible || !evaluated.assetId) continue;
      const synthetic = syntheticGraphicVideoAsset(project, evaluated.assetId);
      if (synthetic) syntheticVideoFrames.set(evaluated.assetId, synthetic);
      continue;
    }
    const definition = layer.source.kind === 'animation' ? graphics.get(layer.source.animationId) : undefined;
    if (!definition) continue;
    const evaluated = evaluateLayerPreTrackState(shot, layer, timeMs, project);
    const frame = evaluated.animationFrame;
    if (!frame || !evaluated.visible || !evaluated.animationVisible) continue;
    const visual = evaluateFlaGraphicVisual({
      definition,
      frameOrdinal: frame.frameOrdinal,
      internalTimeMs: frame.internalTimeMs,
      mode: 'instance',
      instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides,
      instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides,
      hiddenLayers: layer.flaGraphicHiddenLayers,
      instanceTextOverrides: layer.flaGraphicInstanceTextOverrides,
    });
    for (const assetId of visual?.resourceAssetIds ?? []) addFrameResource(assetId);
  }
  return [
    ...project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image' && needed.has(asset.id)),
    ...syntheticVideoFrames.values(),
  ];
}

/** Shared speaker targeting. A null entry means multiple visible occurrences. */
function uniqueVisibleCharacterLayerIds(
  shot: Shot,
  evaluatedShot: EvaluatedShot,
): ReadonlyMap<string, string | null> {
  const visibleLayerIds = new Set(
    evaluatedShot.layers.filter((layer) => layer.visible).map((layer) => layer.id),
  );
  const layerIdsByCharacter = new Map<string, string | null>();
  for (const layer of shot.layers) {
    if (layer.id === shot.backgroundLayerId || layer.source.kind !== 'character' ||
      !visibleLayerIds.has(layer.id)) continue;
    const { characterId } = layer.source;
    layerIdsByCharacter.set(characterId, layerIdsByCharacter.has(characterId) ? null : layer.id);
  }
  return layerIdsByCharacter;
}

type FrameDialoguePerformance = ReturnType<typeof selectDialoguePerformanceBySpeakerLayer>;

function resolveFrameDialoguePerformance(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  activeDialogueId?: string | null,
): FrameDialoguePerformance {
  const visibleIds = new Set(evaluatedShot.layers.filter(({ visible }) => visible).map(({ id }) => id));
  return selectDialoguePerformanceBySpeakerLayer(project, shot, evaluatedShot.timeMs, (id) => visibleIds.has(id), activeDialogueId);
}

/**
 * Applies the transient Mouth projection used by Editor Live Scrub and Product
 * Preview. The real voice start (or silent Dialogue start) anchors an open-first
 * 320ms cycle: 160ms Mouth, then 160ms of the current formal Expression. All other temporal values stay
 * owned by the formal evaluator.
 */
export function projectShotMouth(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  activeDialogueId?: string | null,
  dialogueSilence?: DialogueSilence,
): EvaluatedShot {
  const active = resolveFrameDialoguePerformance(project, shot, evaluatedShot, activeDialogueId);
  return projectResolvedMouth(project, shot, evaluatedShot, active, activeDialogueId, dialogueSilence);
}

/** Never let recording evidence follow a re-recording, splice or explicit performance. */
function steppedOpening({ line, voice }: FrameDialoguePerformance extends ReadonlyMap<string, infer P> ? P : never,
  timeMs: number) {
  const data = line.speechSteps;
  if (!data || line.speechPerformance || line.speechArrangement || line.voiceSplice) return;
  if (!voice) return data.kind === 'temporary' && !line.audioClipId ? (timeMs - line.startMs) % 320 < 160 ? 1 : 0 : undefined;
  if (voice.clip.muted || voice.clip.volume === 0) return 0;
  if (data.kind === 'temporary') {
    return data.reason === 'analysis-unavailable' && data.sha256 === voice.asset.sha256
      ? (timeMs - voice.clip.startMs) % 320 < 160 ? 1 : 0
      : undefined;
  }
  if (voice.asset.sha256 !== data.sha256) return;
  return Number(data.steps[Math.floor(audioClipSourceTimeMs(voice.clip, timeMs) / 40)] ?? 0);
}

function projectResolvedMouth(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  activeByLayer: FrameDialoguePerformance,
  activeDialogueId?: string | null,
  dialogueSilence?: DialogueSilence,
  speechShot: Shot = shot,
): EvaluatedShot {
  const timeMs = evaluatedShot.timeMs;
  const hasAnyMouthCue = shot.timelineEvents.some(
    (event) => event.type === 'mouth-cue' || event.type === 'mouth-pose',
  );
  const fallbackOpenLayers = new Set<string>();
  const openings = new Map<string, number>();
  for (const [layerId, performance] of activeByLayer) {
    if (isMouthOccludedByReviewMark(shot, layerId, timeMs)) continue;
    const opening = steppedOpening(performance, timeMs);
    if (opening !== undefined) openings.set(layerId, opening);
  }
  for (const [layerId, { line, voice }] of activeByLayer) {
    // Explicitly timed silent dialogue can rehearse with the existing
    // open/closed art. Do not reinterpret older legacy/no-source projections.
    if (isAutomaticSpeechDisabled(line) || isMouthOccludedByReviewMark(shot, layerId, timeMs) || (!voice && (line.audioClipId || !line.audioDurationMode) && !openings.has(layerId))) continue;
    const startMs = voice?.clip.startMs ?? line.startMs;
    const silence = voice && dialogueSilence?.[voice.asset.id];
    if (line.voiceSplice && voice && silence?.sha256 === voice.asset.sha256 && silence?.intervals.some(([start, end]) => {
      const sourceTime = audioClipSourceTimeMs(voice.clip, timeMs);
      return sourceTime >= start && sourceTime < end;
    })) continue;
    const character = project.characters.find(({ id }) => id === line.characterId);
    const motion = speechPerformanceMotion(line.speechPerformance, line.speechArrangement);
    if ((openings.has(layerId) ? !openings.get(layerId) : (timeMs - startMs) % motion.periodMs >= motion.openMs) ||
      !character || (character.mode === 'adaptive-parts' && !character.faceBinding) ||
      (!character.mouthOpenAssetId && !character.mouthOpenVisualSource && !independentMouthPair(character))) continue;
    fallbackOpenLayers.add(layerId);
  }
  const talkingCharacters = new Set(project.characters.filter((character) =>
    listCharacterTalkingSources(character).some(({ animationId, playback }) =>
      isCharacterTalkingSourceAvailable(project, animationId, playback))).map((character) => character.id));
  const talkingClips = new Map<string, { clip: AudioClip; silent: boolean }>();
  // A targeted mouth preview can isolate a fallback/cue without stopping
  // independent dedicated talking tracks elsewhere in the shot.
  const dedicatedByLayer = activeDialogueId === undefined ? activeByLayer
    : resolveFrameDialoguePerformance(project, speechShot, evaluatedShot);
  for (const [layerId, performance] of dedicatedByLayer) {
    const { line, voice } = performance;
    if (isAutomaticSpeechDisabled(line) || !line.characterId || !talkingCharacters.has(line.characterId) || !voice) continue;
    const { clip, asset } = voice;
    const analysis = dialogueSilence?.[asset.id];
    const sourceTime = audioClipSourceTimeMs(clip, timeMs);
    const silent = steppedOpening(performance, timeMs) === 0 || Boolean(analysis && analysis.sha256 === asset.sha256 &&
      analysis.intervals.some(([start, end]) => sourceTime >= start && sourceTime < end));
    talkingClips.set(layerId, { clip, silent });
  }
  const hasRestFrames = project.characters.some(character =>
    listCharacterTalkingSources(character).some(({ playback }) => playback?.restFrame !== undefined));
  const hasPoseRest = project.characters.some((character) => character.mouthPoseSet?.driveMode === 'mouth-poses');
  if (activeByLayer.size === 0 && fallbackOpenLayers.size === 0 && !hasAnyMouthCue && talkingClips.size === 0 && !hasRestFrames && !hasPoseRest) return evaluatedShot;
  const talkingTargets = talkingClips.size > 0 || hasRestFrames
    ? uniqueVisibleCharacterLayerIds(shot, evaluatedShot)
    : null;

  let changed = false;
  const layers = evaluatedShot.layers.map((layer): EvaluatedLayer => {
    const shotLayer = shot.layers.find((candidate) => candidate.id === layer.id);
    if (!shotLayer || shotLayer.source.kind !== 'character') return layer;

    const cue = resolveEffectiveMouthCue(shot, layer.id, evaluatedShot.timeMs);
    const layerCharacter = resolveLayerCharacter(project, shotLayer);
    const poseSet = layerCharacter?.mouthPoseSet;
    const performance = activeByLayer.get(layer.id);
    const voiceForLayer = performance?.line;
    const poseEvent = poseSet ? resolveMouthPoseEvent(shot, layer.id, timeMs, (generated) => {
      return Boolean(performance?.voice && voiceForLayer && voiceForLayer.id === generated.dialogueId && !isAutomaticSpeechDisabled(voiceForLayer) &&
        !((voiceForLayer.voiceSplice?.beforeGeneratedMouthPoses?.includes(generated.id)) &&
          timeMs >= voiceForLayer.voiceSplice.changedStartMs && timeMs < voiceForLayer.voiceSplice.changedEndMs));
    }) : undefined;
    const pose = poseEvent && (poseEvent.origin === 'manual' ||
      (poseSet?.driveMode === 'mouth-poses' && cue === 'none'))
      ? poseSet?.poses.find((candidate) => candidate.id === poseEvent.poseId) : undefined;
    if (pose) {
      changed = true;
      return { ...layer, mouthPose: pose };
    }
    const restPose = cue === 'none' && poseSet?.driveMode === 'mouth-poses'
      ? poseSet.poses.find((candidate) => candidate.id === poseSet.restPoseId) : undefined;
    if (
      !layerCharacter ||
      (layerCharacter.mode === 'adaptive-parts' && !layerCharacter.faceBinding)
    ) {
      if (restPose?.target.kind === 'mouth') {
        changed = true;
        return { ...layer, mouthPose: restPose };
      }
      return layer;
    }

    const independent = independentMouthPair(layerCharacter);
    const opening = openings.get(layer.id);
    if (opening !== undefined && restPose && poseSet && !layerCharacter.talkingAnimationId &&
        !layerCharacter.expressionTalkingSources) {
      const mapped = poseSet.poses.find(p => p.id === poseSet.analyzerMapping[opening === 2 ? 'wide' : 'open']);
      if (restPose.target.kind === 'mouth' && layerCharacter.mode === 'adaptive-parts' &&
          layerCharacter.faceBinding?.keepBase && restPose.target.partId !== layerCharacter.faceBinding.targetPartId) {
        changed = true;
        if (!opening) return { ...layer, mouthPose: restPose };
        if (independent) return { ...layer, mouthPose: mapped?.target.kind === 'mouth' &&
          mapped.target.partId === restPose.target.partId && mapped.id !== restPose.id ? mapped : independent.open };
        if (poseSet.poses.length === 1) return { ...layer, mouthPose: restPose, mouthHeight: opening === 2 ? 1.8 : 1.35 };
      } else if (restPose.target.kind === 'face' && mapped?.target.kind === 'face' && mapped.id !== restPose.id) {
        changed = true;
        return { ...layer, mouthPose: opening ? mapped : restPose };
      }
    }
    if (cue !== 'none' && independent) {
      changed = true;
      return { ...layer, mouthPose: independent[cue] };
    }
    const expressionId = layer.currentExpressionId ?? layerCharacter.defaultExpressionId;
    const talking = talkingClips.get(layer.id);
    const dedicated = expressionId ? layerCharacter.expressionTalkingSources?.[expressionId] : undefined;
    const hasTalkingSource = Boolean(layerCharacter.talkingAnimationId ||
      (dedicated && isCharacterTalkingSourceAvailable(project, dedicated.animationId, dedicated.playback)));
    const hasRestFrame = () => resolveCharacterTalkingFace(project, layerCharacter, expressionId, 'rest') !== null;
    if (cue === 'rest') {
      if (hasRestFrame()) {
        changed = true;
        return { ...layer, talkingAnimationElapsedMs: 'rest' };
      }
      if (layer.mouthOverrideAssetId !== null || layer.mouthOpen) {
        const exprId =
          layer.currentExpressionId ?? layerCharacter.defaultExpressionId;
        const expression = (layerCharacter.expressions ?? []).find(
          (candidate) => candidate.id === exprId,
        );
        const restored = { ...layer };
        delete restored.mouthOpen;
        changed = true;
        return {
          ...restored,
          assetId: layer.characterAction ? layer.assetId :
            expression?.assetId ??
            (layerCharacter.mode === 'adaptive-parts' ? '' : layer.assetId),
          mouthOverrideAssetId: null,
        };
      }
      return layer;
    }

    if (cue === 'none' && voiceForLayer && !isAutomaticSpeechDisabled(voiceForLayer) &&
      !voiceForLayer.audioClipId && hasTalkingSource) {
      if (opening === 0) {
        if (hasRestFrame()) {
          changed = true;
          return { ...layer, talkingAnimationElapsedMs: 'rest' };
        }
      } else {
        changed = true;
        return { ...layer, talkingAnimationElapsedMs: timeMs - voiceForLayer.startMs };
      }
    }
    if (cue === 'none' && (talking || talkingTargets?.get(layerCharacter.id) === layer.id)) {
      if (talking && !talking.silent && hasTalkingSource) {
        changed = true;
        return { ...layer, talkingAnimationElapsedMs: evaluatedShot.timeMs - talking.clip.startMs };
      }
      if (hasRestFrame()) {
        changed = true;
        return { ...layer, talkingAnimationElapsedMs: 'rest' };
      }
    }

    const shouldOpenFromCue = cue === 'open';
    const shouldOpenFromDialogue =
      cue === 'none' &&
      !hasTalkingSource &&
      fallbackOpenLayers.has(layer.id);
    if (!shouldOpenFromCue && !shouldOpenFromDialogue) {
      if (restPose) {
        changed = true;
        return { ...layer, mouthPose: restPose };
      }
      return layer;
    }

    if (shouldOpenFromDialogue && restPose?.target.kind === 'mouth') {
      const openPose = independent?.open ?? poseSet?.poses.find(({ id }) => id === poseSet.analyzerMapping.open);
      changed = true;
      const sameSlot = openPose?.target.kind === 'mouth' && openPose.target.partId === restPose.target.partId;
      return { ...layer, mouthPose: sameSlot ? openPose : restPose };
    }

    if (
      !layerCharacter.mouthOpenAssetId &&
      !layerCharacter.mouthOpenVisualSource
    ) {
      return layer;
    }
    const mouthAsset = layerCharacter.mouthOpenAssetId
      ? project.assets.find(
          (candidate) => candidate.id === layerCharacter.mouthOpenAssetId,
        )
      : undefined;
    if (!layerCharacter.mouthOpenVisualSource && mouthAsset?.kind !== 'image') {
      return layer;
    }
    if (
      (layerCharacter.mouthOpenVisualSource
        ? layer.mouthOpen
        : layer.assetId === mouthAsset?.id) &&
      layer.mouthOverrideAssetId === (mouthAsset?.id ?? null)
    ) {
      return layer;
    }
    changed = true;
    return {
      ...layer,
      assetId: layer.characterAction ? layer.assetId : mouthAsset?.id ?? layer.assetId,
      mouthOverrideAssetId: mouthAsset?.id ?? null,
      ...(layerCharacter.mouthOpenVisualSource ? { mouthOpen: true } : {}),
    };
  });

  return changed ? { ...evaluatedShot, layers } : evaluatedShot;
}

function clearHeadGroupMotion(evaluatedShot: EvaluatedShot): EvaluatedShot {
  if (!evaluatedShot.layers.some((layer) => layer.headGroupTransform)) {
    return evaluatedShot;
  }
  return {
    ...evaluatedShot,
    layers: evaluatedShot.layers.map((layer) => {
      if (!layer.headGroupTransform) return layer;
      const neutralLayer = { ...layer };
      delete neutralLayer.headGroupTransform;
      delete neutralLayer.speechHeadPartIds;
      return neutralLayer;
    }),
  };
}

function projectResolvedHeadMotion(
  project: Project,
  evaluatedShot: EvaluatedShot,
  activeByLayer: FrameDialoguePerformance,
): EvaluatedShot {
  const neutralShot = clearHeadGroupMotion(evaluatedShot);
  if (activeByLayer.size === 0) return neutralShot;
  let changed = false;
  const layers = neutralShot.layers.map((layer) => {
    const performance = activeByLayer.get(layer.id);
    if (!performance || isAutomaticSpeechDisabled(performance.line) ||
        steppedOpening(performance, evaluatedShot.timeMs) !== undefined) return layer;
    const { line, startMs, endMs } = performance;
    const character = project.characters.find(({ id }) => id === line.characterId);
    const supportsHeadMotion =
      (character?.mode === 'composite' && Boolean(character.head)) ||
      (character?.mode === 'adaptive-parts' && Boolean(line.speechHeadPartIds?.length || character.headMotionBinding?.partIds.length));
    if (!character || !supportsHeadMotion) return layer;
    const headGroupTransform = resolveTalkingHeadMotionTransform(
      neutralShot.timeMs - startMs, endMs - startMs,
      (character.talkingHeadMotionIntensityPercent ?? 100) * speechPerformanceMotion(line.speechPerformance, line.speechArrangement).headPercent / 100,
    );
    if (!headGroupTransform.translateX && !headGroupTransform.translateY && !headGroupTransform.rotationDeg) return layer;
    changed = true;
    return { ...layer, headGroupTransform, speechHeadPartIds: line.speechHeadPartIds };
  });
  return changed ? { ...neutralShot, layers } : neutralShot;
}

/**
 * Shared read-only Dialogue projection for editor, Product Preview, and Export.
 * Speech belongs to each occurrence, independently of subtitle visibility.
 */
export function projectShotDialogueVisual(
  project: Project,
  shot: Shot,
  evaluatedShot: EvaluatedShot,
  explicitActiveDialogueId?: string | null,
  dialogueSilence?: DialogueSilence,
  speechShot: Shot = shot,
): EvaluatedShot {
  const active = resolveFrameDialoguePerformance(project, speechShot, evaluatedShot, explicitActiveDialogueId);
  const withMouth = projectResolvedMouth(project, shot, evaluatedShot, active, explicitActiveDialogueId, dialogueSilence, speechShot);
  const withHead = projectResolvedHeadMotion(project, withMouth, active);
  if (!withHead.layers.some(({ headGroupTransform }) => headGroupTransform)) return withHead;
  const hasActiveAttachment = shot.layers.some((layer) => {
    const binding = resolveLayerParentBindingAtTime(layer, withHead.timeMs);
    return Boolean(binding.parentLayerId && binding.parentAttachment);
  });
  return hasActiveAttachment
    ? { ...withHead, layers: applyLayerParenting(project, shot, withHead.layers, withHead.timeMs) }
    : withHead;
}
