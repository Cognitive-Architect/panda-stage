import { imageSourceIdentity } from '../models/partSourceEvidence';
import { flaGraphicImageReference } from '../models/flaGraphicStructure';
import { captureBorrowedGaitRhythms, sameGaitRhythmSource } from './CharacterGaitRhythm';
import { MAX_BORROWED_GAIT_RHYTHMS, type GaitRhythm, type GaitRhythmSource } from '../models/gaitRhythm';
import { actionBindingHash, actionDefinitionHash, borrowedActionContentHash } from './BorrowedCharacterAction';
import { ensembleRecipeAssetDependencies } from '../models/actionRecipe';
import type { CompositionDefinition } from '../models/composition';
import { actorResourceRequiredSlots, findActorResource, nativeActorResources, planActorResource, remapActorResource,
  type ActorResource } from './ProjectActorResourceTransfer';
import type { UserMotionPreset } from '../models/userMotionPreset';
import { BUILTIN_UNIVERSAL_MOTIONS } from '../universal-motion-library';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveCharacterPartAttachmentsAtTime } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { DialogueService } from './DialogueService';
import { voiceProfileHash } from '../selectors/dialogueVoiceProfile';
import type { ActionRecipe } from '../models/actionRecipe';
import type { ReusableAnimationSegment } from '../models/reusableAnimationSegment';
import { resolveFlaGraphicPreviewTimeline } from '../selectors/animationSourceTimeline';
import type { SharedSceneDefinition } from '../models/sharedScene';
import type { ShotTemplate } from '../models/shotTemplate';
import { ShotSchema } from '../models/shot';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { remapBorrowedRigAssets, resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { parkedRigRecords, parkedRigVisualSources } from '../selectors/parkedRigResources';
import { layerAppearanceAssetIds } from '../selectors/layerCharacterAppearance';
import {
  isFlaGraphicDefinition,
  CharacterActionSchema,
  ProjectSchema,
  resolveCharacterPartVisualSource,
  type AnimationDefinition,
  type Asset,
  type Character,
  type CharacterAction,
  type CharacterPartVisualSource,
  type CharacterBodyPose,
  type CharacterExpression,
  type CharacterMotionMapping,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureNode,
  type ImageAsset,
  type MouthPose,
  type MouthPoseSet,
  type Project,
  type ProjectAnimationDefinition,
  type Shot,
  type ShotTemplateSnapshot,
  type SubtitleStyle,
  type TimelineEvent,
  type VoiceProfile,
} from '../models';
import {
  analyzeProjectResourceReuse,
  resolveDefinitionReusePlan,
  resolveSharedActionForImport,
  dedupeImportedMotionMappings,
  type ImportedMotionMappingCandidate,
  type ProjectResourceReusableDefinition,
  type ProjectResourceReuseDiagnostic,
  type ProjectResourceReuseSelection,
} from './ProjectResourceImportReuse';
import { buildShotFromTemplateSnapshot, rebindShotContentCharacterActions, remapShotLayerSourceDefinition } from './ShotService';

export type ProjectResourceImportItemKind =
  | 'character'
  | 'animation'
  | 'image' | 'audio'
  | 'shot-template'
  | 'whole-shot'
  | 'composition'
  | 'shared-scene'
  | 'animation-segment'
  | 'motion-preset'
  | 'character-action'
  | 'character-pose'
  | 'character-skin'
  | 'action-recipe'
  | 'universal-motion';

export interface ProjectResourceImportSelection {
  kind: ProjectResourceImportItemKind;
  id: string;
  templateMode?: 'instantiate' | 'retain';
  gaitRhythmSource?: GaitRhythmSource;
  motionOnly?: boolean;
  dialogueOverrides?: readonly { dialogueId: string; text: string; voice: 'keep' | 'clear' }[];
  actorOverrides?: readonly { layerId: string; characterId: string; voice: 'keep' | 'clear' }[];
  actionTarget?: { characterId: string; partMap: Record<string, string>; boneMap?: Record<string, string> };
}

export interface ProjectResourceImportCatalogItem {
  id: string;
  kind: ProjectResourceImportItemKind;
  name: string;
  mode?: Character['mode'];
  animationKind?: 'fla-graphic' | 'frame-sequence';
  usage?: ImageAsset['usage'];
  dependencyAssetCount: number;
  dependencyAnimationCount: number;
  dependencyMotionPresetCount?: number;
  sourceCharacterId?: string;
  requiredPartIds?: string[];
  requiredBoneIds?: string[];
  sourcePartNames?: Record<string, string>;
  sourceBoneNames?: Record<string, string>;
  requiredTargetBindingCount?: number;
  hasNameConflict: boolean;
  supported: boolean;
  reason?: string;
  /** Present for `shot-template` options: the snapshot's shot duration. */
  durationMs?: number;
  /** Present for `shot-template` options: retained structure layer count. */
  layerCount?: number;
  /** Present for `shot-template` options: retained audio clip count. */
  audioClipCount?: number;
}

export interface ProjectResourceImportClosure {
  characters: Character[];
  animations: ProjectAnimationDefinition[];
  assets: Asset[];
  voiceProfiles: VoiceProfile[];
  subtitleStyles: SubtitleStyle[];
  /** Source template IDs whose dependencies are needed for either import mode. */
  shotTemplateIds: string[];
  wholeShotIds?: string[];
  compositionIds?: string[];
  sharedSceneIds?: string[];
  animationSegmentIds?: string[];
  motionPresetIds?: string[];
  actionRecipeIds?: string[];
  universalMotionIds?: string[];
  /**
   * Source character IDs directly referenced by selected templates. These
   * characters are copied (never reused) because template clips and attachments
   * reference their internal expression/action/part identities.
   */
  templateCharacterIds: string[];
  /** Asset IDs that exist in the source project and are required by the closure. */
  assetIds: string[];
  animationIds: string[];
  characterIds: string[];
  voiceProfileIds: string[];
  subtitleStyleIds: string[];
  issues: string[];
}

export interface ProjectResourceImportPreviewPlan {
  selectedCount: number;
  characterCount: number;
  animationCount: number;
  assetCount: number;
  templateCount: number;
  wholeShotCount?: number;
  animationSegmentCount?: number;
  motionPresetCount?: number;
  actionRecipeCount?: number;
  actionPlans?: ActionPlan[];
  retainedTemplateCount?: number;
  instantiatedShotCount?: number;
  retainedTemplates?: Array<{ sourceId: string; sourceName: string; proposedName: string }>;
  subtitleStyleCount: number;
  reusableAssetCount: number;
  newFileCount: number;
  reusedCharacterCount: number;
  reusedAnimationCount: number;
  reusableDefinitions: Array<{
    kind: 'character' | 'animation';
    sourceId: string;
    sourceName: string;
    targetId: string;
    targetName: string;
  }>;
  /** Definitions that survived dependency-closure checks and will actually be reused. */
  effectiveReusedDefinitions: Array<{
    kind: 'character' | 'animation';
    sourceId: string;
    sourceName: string;
    targetId: string;
    targetName: string;
  }>;
  reuseDiagnostics: ProjectResourceReuseDiagnostic[];
  nameConflicts: Array<{
    kind: 'character' | 'animation';
    sourceName: string;
    resolvedName: string;
  }>;
  issues: string[];
}

export interface PlannedAssetTransfer {
  sourceAsset: Asset;
  targetId: string;
  reused: boolean;
  /** Target relativePath (e.g. `assets/foo.png`) when copied, or existing asset's relativePath when reused. */
  targetRelativePath: string;
  sha256?: string;
}

export interface BuiltProjectResourceImportCandidate {
  project: Project;
  importedAssets: Asset[];
  reusedAssetIds: string[];
  importedAnimations: ProjectAnimationDefinition[];
  reusedAnimationIds: string[];
  importedCharacters: Character[];
  reusedCharacterIds: string[];
  importedVoiceProfiles: VoiceProfile[];
  importedSubtitleStyles: SubtitleStyle[];
  createdShotIds: string[];
  shotTemplateResults: Array<{ sourceId: string; targetId: string; mode: 'instantiate' | 'retain' }>;
  importedShotTemplateIds?: string[];
  wholeShotResults?: { sourceId: string; targetId: string }[];
  compositionResults?: { sourceId: string; targetId: string }[];
  importedAnimationSegmentIds?: string[];
  importedMotionPresetIds?: string[];
  importedActions?: { sourceId: string; characterId: string; actionId: string; reused?: true }[];
  importedActionRecipeIds?: string[];
  assetIdMap: Map<string, string>;
  animationIdMap: Map<string, string>;
  characterIdMap: Map<string, string>;
  characterExpressionIdMaps: Map<string, Map<string, string>>;
  characterActionIdMaps: Map<string, Map<string, string>>;
  voiceProfileIdMap: Map<string, string>;
  characterMouthPoseIdMaps: Map<string, Map<string, string>>;
  nameConflicts: Array<{
    kind: 'character' | 'animation';
    sourceName: string;
    resolvedName: string;
  }>;
}

function retainedShotTemplateIds(selections: readonly ProjectResourceImportSelection[]): Set<string> {
  const modes = new Map<string, 'retain' | 'instantiate'>();
  for (const selection of selections) {
    if (selection.kind !== 'shot-template') continue;
    const mode = selection.templateMode ?? 'instantiate';
    if (modes.has(selection.id) && modes.get(selection.id) !== mode) {
      throw new Error('Choose one import mode per Shot template.');
    }
    modes.set(selection.id, mode);
  }
  return new Set([...modes].filter(([, mode]) => mode === 'retain').map(([id]) => id));
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/svg+xml',
]);

const SUPPORTED_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
]);

export function normalizeResourceName(name: string): string {
  return name.trim().toLocaleLowerCase('en-US');
}

export function allocateUniqueResourceName(
  rawName: string,
  occupiedNames: Set<string>,
): { name: string; conflicted: boolean } {
  const trimmed = rawName.trim();
  const baseKey = normalizeResourceName(trimmed);
  if (!occupiedNames.has(baseKey)) {
    occupiedNames.add(baseKey);
    return { name: trimmed, conflicted: false };
  }
  for (let suffix = 2; suffix <= 10_000; suffix += 1) {
    const marker = ` (${suffix})`;
    const candidate = `${Array.from(trimmed)
      .slice(0, 200 - marker.length)
      .join('')
      .trimEnd()}${marker}`;
    const key = normalizeResourceName(candidate);
    if (occupiedNames.has(key)) continue;
    occupiedNames.add(key);
    return { name: candidate, conflicted: true };
  }
  throw new Error(`Could not allocate a unique name for ${trimmed}.`);
}

export function isAssetSupportedForCrossProjectImport(asset: Asset): string | null {
  if (asset.kind === 'image') {
    const mime = asset.mimeType.trim().toLowerCase();
    if (!SUPPORTED_IMAGE_MIMES.has(mime)) {
      return `不支持的图片格式（${asset.mimeType}）`;
    }
    return null;
  }
  if (asset.kind === 'audio') {
    const mime = asset.mimeType.trim().toLowerCase();
    if (!SUPPORTED_AUDIO_MIMES.has(mime)) {
      return `不支持的音频格式（${asset.mimeType}）`;
    }
    return null;
  }
  return '当前首版暂不支持跨项目导入视频素材';
}

/**
 * Finds all JSON-level compatible target asset candidates for a source asset.
 * Never matches by name or UUID alone; requires matching content hash, kind,
 * MIME type, and image dimensions, and excludes internal FLA Graphic frames.
 * Main process must still verify the candidate's actual on-disk file & hash
 * before committing reuse.
 */
export function findProvablyReusableTargetAssets(
  targetProject: Project,
  sourceAsset: Asset,
  verifiedSourceSha256?: string,
): Asset[] {
  const sourceHash = verifiedSourceSha256 ?? sourceAsset.sha256;
  if (!sourceHash) return [];
  if (sourceAsset.kind === 'image' && (sourceAsset.flaGraphicFrame || sourceAsset.derivedSource?.origin === 'expression-tone' || sourceAsset.derivedSource?.skinRecolor)) {
    return [];
  }
  const matches: Asset[] = [];
  for (const candidate of targetProject.assets) {
    if (candidate.kind !== sourceAsset.kind) continue;
    if (!candidate.sha256 || candidate.sha256 !== sourceHash) continue;
    if (
      candidate.mimeType.trim().toLowerCase() !==
      sourceAsset.mimeType.trim().toLowerCase()
    ) {
      continue;
    }
    if (candidate.kind === 'image' && sourceAsset.kind === 'image') {
      if (candidate.flaGraphicFrame || candidate.derivedSource?.origin === 'expression-tone' || candidate.derivedSource?.skinRecolor) continue;
      if (
        candidate.width !== sourceAsset.width ||
        candidate.height !== sourceAsset.height
      ) {
        continue;
      }
      matches.push(candidate);
      continue;
    }
    if (candidate.kind === 'audio' && sourceAsset.kind === 'audio') {
      matches.push(candidate);
    }
  }
  return matches;
}

/**
 * Finds the first JSON-level compatible existing asset in the target project.
 */
export function findProvablyReusableTargetAsset(
  targetProject: Project,
  sourceAsset: Asset,
  verifiedSourceSha256?: string,
): Asset | null {
  return (
    findProvablyReusableTargetAssets(
      targetProject,
      sourceAsset,
      verifiedSourceSha256,
    )[0] ?? null
  );
}

/** All Layer-owned visual sources, not just those reachable from its definition. */
function* layerPartVisualSources(layer: Shot['layers'][number]) {
  for (const basis of layer.shotMotion?.adaptiveBasis?.parts ?? []) yield basis.visualSource;
  yield* parkedRigVisualSources(layer);
  for (const { visual } of Object.values(layer.characterPartOverrides ?? {})) {
    if (visual) yield visual.source;
  }
}

/** Include persisted keys even when the source is used at only one point in the shot. */
function retainedTemplateDefinitionOwners(snapshot: ShotTemplateSnapshot): Set<string> {
  const ids = new Set<string>();
  const hidden = snapshot.retainedBeyondDuration;
  for (const layer of snapshot.layers) {
    const owner = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    if (owner && (hidden?.controllerKeys?.some(key => key.layerId === layer.id) ||
      hidden?.timelineEvents.some(event => event.layerId === layer.id && event.type === 'character-skin'))) ids.add(owner);
    for (const record of parkedRigRecords(layer)) {
      const historicalOwner = record.sourceCharacterId ?? owner;
      if (historicalOwner && (record.skinId || record.skinEvents?.length || record.controllerTracks?.length ||
        record.controllerValues || record.controllerUnboundRanges?.length)) ids.add(historicalOwner);
    }
  }
  return ids;
}

function* retainedTemplateSkinAssets(project: Pick<Project, 'characters'>, snapshot: ShotTemplateSnapshot) {
  const owners = retainedTemplateDefinitionOwners(snapshot);
  for (const character of project.characters) {
    if (!owners.has(character.id) || character.mode === 'composite') continue;
    for (const skin of character.skins ?? []) yield* layerAppearanceAssetIds(skin);
  }
}

function* timelinePartVisualSources(events: Shot['timelineEvents']) {
  for (const event of events) {
    if (event.type === 'character-part-attachment' && event.attachment.kind === 'source') {
      yield event.attachment.visual.source;
    }
  }
}

/**
 * Forward dependency closure collector using a visited set + type/source-ID maps.
 * Guarantees each shared dependency is collected once even across cycles or
 * multiple selected items sharing animations/assets.
 */
/** A whole Shot explicitly opted into by desktop automation, never a stored template. */
type ShotSource = { id: string; name: string; authored?: Shot; snapshot: ShotTemplateSnapshot & Partial<Pick<Shot, 'dialogues' | 'dialogueAnchors' | 'sharedSceneLink' | 'recurringRules' | 'timelineMarkers' | 'effectCues'>> };
function shotSources(project: Project, templateIds: readonly string[], wholeIds: readonly string[] = [], compositionIds: readonly string[] = []): ShotSource[] {
  const snapshotIds = new Set(templateIds), authoredIds = new Set(wholeIds), nativeIds = new Set(compositionIds);
  return [...(project.shotTemplates ?? []).filter(item => snapshotIds.has(item.id)),
    ...project.shots.filter(shot => authoredIds.has(shot.id)).map(shot => ({ id: shot.id, name: shot.name, snapshot: shot, authored: shot })),
    ...(project.compositions ?? []).filter(row => nativeIds.has(row.id)).map(row => ({ id: row.id, name: row.name, snapshot: row.content }))];
}

function alternateShotTakes(project: Project, shot: Shot) {
  const set = project.shotTakes?.find(item => item.shotId === shot.id);
  return set?.takes.filter(take => take.id !== set.activeId).map(take => {
    try {
      return { id: take.id, name: take.name, shot: ShotSchema.parse(readShotTake(shot, take.overrides)) };
    } catch {
      throw new Error(`镜头“${shot.name}”的方案“${take.name}”无法读取。请在来源工程核对该方案，或跳过此镜头。`);
    }
  }) ?? [];
}

type WholeShotOverrides = Pick<ProjectResourceImportSelection, 'actorOverrides' | 'dialogueOverrides'>;

function applyWholeShotOverrides(project: Project, source: Shot, options?: WholeShotOverrides): Shot {
  if (!options?.actorOverrides?.length && !options?.dialogueOverrides?.length) return source;
  // DialogueService's domain dependencies can load this planner before the class initializes.
  const dialogueEditor = new DialogueService();
  let working = project;
  const currentShot = () => working.shots.find(shot => shot.id === source.id)!;
  const replace = (shot: Shot) => { working = { ...working, shots: working.shots.map(item => item.id === source.id ? shot : item) }; };
  const clearVoice = (line: Shot['dialogues'][number]) => {
    if (line.preparedAudio) working = dialogueEditor.prepareDialogueAudio(working, source.id, line.id, null);
    if (!line.audioClipId) return;
    working = dialogueEditor.unbindAudio(working, source.id, line.id);
    const shot = currentShot();
    const retained = shot.retainedBeyondDuration;
    // Remove only the retired voice's hidden tail, not audio shared with another line.
    if (retained && !shot.dialogues.some(item => item.audioClipId === line.audioClipId)) {
      replace({ ...shot, retainedBeyondDuration: { ...retained,
        audioClips: retained.audioClips.filter(clip => clip.id !== line.audioClipId),
      } });
    }
  };

  const plainEvents = new Set<TimelineEvent['type']>(['move', 'scale', 'opacity', 'shake', 'flip', 'visibility']);
  for (const edit of options.actorOverrides ?? []) {
    const authoredLayer = source.layers.find(layer => layer.id === edit.layerId);
    const layer = currentShot().layers.find(item => item.id === edit.layerId);
    const replacement = project.characters.find(character => character.id === edit.characterId);
    if (!authoredLayer || authoredLayer.source.kind !== 'character' || !layer || replacement?.mode !== 'single-image') {
      throw new Error(`找不到完整镜头中的角色实例或所选整图角色：${edit.layerId}。`);
    }
    const originalId = authoredLayer.source.characterId;
    const original = project.characters.find(character => character.id === originalId);
    if (original?.id === replacement.id) continue;
    if (original?.mode !== 'single-image') throw new Error(`角色“${layer.name}”不是可独立替换的整图角色。`);
    const retained = source.retainedBeyondDuration;
    const map = source.sharedSceneLink?.memberLayerIds;
    const outOfScope = layer.locked || layer.id === source.backgroundLayerId ||
      (layer.source.kind === 'character' && layer.source.expressionId !== undefined && layer.source.expressionId !== original.defaultExpressionId) ||
      Boolean(layer.characterAppearance || layer.characterPartOverrides || layer.characterBoneBasePose || layer.pinWarp ||
        layer.endEffectorLocks || layer.controllerValues || layer.controllerTracks?.length || layer.controllerUnboundRanges?.length ||
        layer.creativeActionBindings?.length || layer.parkedRigPerformance || layer.parkedRigBacklog?.length ||
        layer.parkedRigParents?.length || layer.parkedRigActionLink || layer.animationTimeLink || layer.parentLayerId ||
        layer.parentKeys?.length || layer.parentAttachment || layer.parentSpaceOffset || layer.shotMotion?.adaptiveBasis ||
        layer.shotMotion?.graphicBasis || layer.shotMotion?.tracks.some(track => track.target.kind !== 'layer')) ||
      (map && Object.values(map).includes(layer.id)) || source.creativeIntents?.length || source.recurringRules?.length ||
      [...source.timelineEvents, ...retained?.timelineEvents ?? []].some(event => event.layerId === layer.id && !plainEvents.has(event.type)) ||
      retained?.motionKeys.some(key => key.layerId === layer.id && key.target.kind !== 'layer') ||
      retained?.controllerKeys?.some(key => key.layerId === layer.id) ||
      retained?.parentKeys?.some(key => key.layerId === layer.id || key.key.parentLayerId === layer.id) ||
      source.layers.some(child => child.id !== layer.id && (child.parentLayerId === layer.id ||
        child.parentKeys?.some(key => key.parentLayerId === layer.id) || child.parkedRigParents?.some(parent => parent.parentId === layer.id)));
    if (outOfScope) throw new Error(`角色“${layer.name}”有受保护的实例、共享布景或专属表演；仅支持普通整图角色的独立副本替换。`);
    const sameSource = source.layers.filter(item => item.source.kind === 'character' && item.source.characterId === original.id);
    const following = source.dialogues.filter(line => line.characterId === original.id && line.speakerLayerId !== null &&
      (line.speakerLayerId === undefined || line.speakerLayerId === layer.id));
    if (sameSource.length !== 1 && following.some(line => line.speakerLayerId === undefined)) {
      throw new Error(`角色“${layer.name}”有未指明说话实例的对白，请先确认归属再替换。`);
    }
    for (const line of following) {
      working = dialogueEditor.update(working, { shotId: source.id, dialogueId: line.id, useAutomaticSpeaker: true });
    }
    const shot = currentShot();
    const { visualPlaceholder, ...instance } = layer;
    void visualPlaceholder;
    replace({ ...shot, layers: shot.layers.map(item => item.id !== layer.id ? item : {
      ...instance, source: { kind: 'character', characterId: replacement.id, expressionId: replacement.defaultExpressionId },
    }) });
    for (const line of following) {
      working = dialogueEditor.update(working, { shotId: source.id, dialogueId: line.id,
        characterId: replacement.id, speakerLayerId: layer.id });
      if (edit.voice === 'clear') clearVoice(line);
    }
  }

  for (const edit of options.dialogueOverrides ?? []) {
    const line = currentShot().dialogues.find(item => item.id === edit.dialogueId);
    if (!line) throw new Error(`在来源镜头“${source.name}”中找不到对白 ${edit.dialogueId}。`);
    working = dialogueEditor.update(working, { shotId: source.id, dialogueId: line.id, text: edit.text });
    if (edit.voice === 'clear') clearVoice(line);
  }
  return currentShot();
}

const matchesWholeShotStage = (source: Project, target: Project) =>
  source.fps === target.fps && source.width === target.width && source.height === target.height;

function createResourceClosureCatalogs(project: Project) {
  const byId = <T extends { id: string }>(rows: readonly T[] | undefined) =>
    new Map((rows ?? []).map(row => [row.id, row] as const));
  return {
    assetsById: byId(project.assets),
    animationsById: byId(project.animations),
    charactersById: byId(project.characters),
    voiceProfilesById: byId(project.voiceProfiles),
    subtitleStylesById: byId(project.subtitleStyles),
    shotTemplatesById: byId(project.shotTemplates),
    shotsById: byId(project.shots),
    scenesById: byId(project.sharedScenes),
    motionPresets: byId(project.userMotionPresets),
    actionRecipes: byId(project.actionRecipes),
    animationAssetIds: new Map<ProjectAnimationDefinition, readonly string[]>(),
  };
}

type ResourceClosureCatalogs = ReturnType<typeof createResourceClosureCatalogs>;

function animationDependencyIds(animation: ProjectAnimationDefinition, catalogs: ResourceClosureCatalogs): readonly string[] {
  const cached = catalogs.animationAssetIds.get(animation);
  if (cached) return cached;
  const ids = new Set<string>();
  const structure = isFlaGraphicDefinition(animation) ? animation.structure : undefined;
  const structuredOrdinals = new Set<number>();
  if (structure) {
    const visitedDefs = new Set<string>();
    const walk = (nodes: readonly FlaGraphicStructureNode[]): void => {
      for (const node of nodes) {
        const image = flaGraphicImageReference(node);
        if (image?.drawable) ids.add(image.id);
        else if (node.type === 'group') walk(node.children);
        else if (node.type === 'symbol') {
          if (node.nestedDefinitionId) {
            if (visitedDefs.has(node.nestedDefinitionId)) continue;
            visitedDefs.add(node.nestedDefinitionId);
            const nested = structure.symbolDefinitions?.[node.nestedDefinitionId];
            if (nested) walk(nested.children);
          } else if (node.children) walk(node.children);
        }
      }
    };
    for (const frame of structure.frames) {
      structuredOrdinals.add(frame.ordinal);
      for (const layer of frame.layers) walk(layer.nodes);
    }
    for (const [defId, definition] of Object.entries(structure.symbolDefinitions ?? {})) {
      if (visitedDefs.has(defId)) continue;
      visitedDefs.add(defId);
      walk(definition.children);
    }
  }
  for (const frame of animation.frames) {
    if (frame.assetId && (!structuredOrdinals.has(frame.ordinal) || catalogs.assetsById.has(frame.assetId))) {
      // Structured frames may have an optional rendered fallback asset.
      ids.add(frame.assetId);
    }
  }
  const compiled = [...ids];
  catalogs.animationAssetIds.set(animation, compiled);
  return compiled;
}

export function collectProjectResourceClosure(
  sourceProject: Project,
  selections: readonly ProjectResourceImportSelection[],
  observeAsset?: (asset: Asset) => void,
): ProjectResourceImportClosure {
  return collectResourceClosure(sourceProject, selections, createResourceClosureCatalogs(sourceProject), observeAsset);
}

function collectResourceClosure(
  sourceProject: Project,
  selections: readonly ProjectResourceImportSelection[],
  catalogs: ResourceClosureCatalogs,
  observeAsset?: (asset: Asset) => void,
  purpose: 'import' | 'delivery' = 'import',
): ProjectResourceImportClosure {
  const { assetsById, animationsById, charactersById, voiceProfilesById, subtitleStylesById, shotTemplatesById,
    shotsById, scenesById, motionPresets, actionRecipes } = catalogs;

  const visited = new Set<string>();
  const collectedCharacters = new Map<string, Character>();
  const collectedAnimations = new Map<string, ProjectAnimationDefinition>();
  const collectedAssets = new Map<string, Asset>();
  const collectedVoiceProfiles = new Map<string, VoiceProfile>();
  const collectedSubtitleStyles = new Map<string, SubtitleStyle>();
  const collectedShotTemplateIds: string[] = [];
  const collectedWholeShotIds: string[] = [];
  const collectedCompositions = new Set<string>();
  const compositionById = new Map(sourceProject.compositions?.map(row => [row.id, row]));
  const collectedSharedSceneIds = new Set<string>();
  const collectedSegmentIds = new Set<string>();
  const collectedPresetIds = new Set<string>();
  const collectedRecipeIds = new Set<string>();
  const collectedUniversalMotionIds = new Set<string>();
  const collectMotionPreset = (id: string, owner: string) => {
    if (!motionPresets.has(id)) {
      issues.push(`${owner}引用的运动预设不存在：${id}`);
      return;
    }
    collectedPresetIds.add(id);
  };
  const collectedTemplateCharacterIds = new Set<string>();
  const issues: string[] = [];

  const collectAsset = (
    assetId: string,
    expectedKind: 'image' | 'audio' | 'video' | 'any',
    ownerLabel: string,
  ): void => {
    const key = `asset:${assetId}`;
    if (visited.has(key)) return;
    visited.add(key);

    const asset = assetsById.get(assetId);
    if (!asset) {
      issues.push(`${ownerLabel}引用的素材不存在`);
      return;
    }
    if (expectedKind !== 'any' && asset.kind !== expectedKind) {
      issues.push(`${ownerLabel}引用的素材“${asset.name}”类型不匹配`);
      return;
    }
    observeAsset?.(asset);
    const unsupported = purpose === 'import' ? isAssetSupportedForCrossProjectImport(asset) : null;
    if (unsupported) {
      issues.push(`${ownerLabel}依赖的“${asset.name}”：${unsupported}`);
      return;
    }
    if (asset.kind === 'image' && asset.derivedSource?.origin === 'expression-tone' && asset.derivedSource.sourceAssetId) {
      collectAsset(asset.derivedSource.sourceAssetId, 'image', `表情“${asset.name}”的原图`);
    }
    collectedAssets.set(asset.id, asset);
  };

  const collectAnimation = (animationId: string, ownerLabel: string): void => {
    const key = `animation:${animationId}`;
    if (visited.has(key)) return;
    visited.add(key);

    const animation = animationsById.get(animationId);
    if (!animation) {
      issues.push(`${ownerLabel}引用的 Graphic 或动画不存在`);
      return;
    }
    collectedAnimations.set(animation.id, animation);
    const animLabel = `Graphic/动画“${animation.name}”`;

    for (const assetId of animationDependencyIds(animation, catalogs)) collectAsset(assetId, 'image', animLabel);
  };

  const collectCharacter = (characterId: string): void => {
    const key = `character:${characterId}`;
    if (visited.has(key)) return;
    visited.add(key);

    const character = charactersById.get(characterId);
    if (!character) {
      issues.push('所选角色在来源项目中不存在');
      return;
    }
    const charLabel = `角色“${character.name}”`;
    const voiceProfile = voiceProfilesById.get(character.defaultVoiceProfileId);
    if (!voiceProfile || voiceProfile.characterId !== character.id) {
      issues.push(`${charLabel}缺少有效的默认配音档案`);
      return;
    }
    collectedCharacters.set(character.id, character);
    // A standalone Character is also an offline package, not only its default outfit.
    if (character.mode !== 'composite') for (const skin of character.skins ?? []) {
      for (const assetId of layerAppearanceAssetIds(skin)) collectAsset(assetId, 'image', `${charLabel}的皮肤“${skin.name}”`);
    }
    if (!visited.has(`voiceProfile:${voiceProfile.id}`)) {
      visited.add(`voiceProfile:${voiceProfile.id}`);
      collectedVoiceProfiles.set(voiceProfile.id, voiceProfile);
    }

    if (character.talkingAnimationId) {
      collectAnimation(character.talkingAnimationId, charLabel);
    }
    for (const source of Object.values(character.expressionTalkingSources ?? {})) {
      collectAnimation(source.animationId, charLabel);
    }
    for (const pose of character.mouthPoseSet?.poses ?? []) {
      if (pose.source.kind === 'image') {
        collectAsset(pose.source.assetId, 'image', charLabel);
      } else {
        collectAnimation(pose.source.animationId, charLabel);
      }
    }
    for (const action of character.actions ?? []) {
      if (!('kind' in action)) {
        collectAnimation(action.animationId, charLabel);
      }
    }

    if (character.mode === 'adaptive-parts') {
      for (const part of character.parts) {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (visualSource.kind === 'image') {
          collectAsset(visualSource.assetId, 'image', charLabel);
          // A missing legacy original must not block importing the current image.
          const originalId = part.autoRigBaseline?.originalAssetId;
          if (originalId && assetsById.get(originalId)?.kind === 'image') {
            collectAsset(originalId, 'image', charLabel);
          }
        } else {
          collectAnimation(visualSource.animationId, charLabel);
        }
      }
      for (const expression of character.expressions ?? []) {
        if (expression.visualSource) {
          collectAnimation(expression.visualSource.animationId, charLabel);
        } else if (expression.assetId) {
          collectAsset(expression.assetId, 'image', charLabel);
        }
      }
      for (const part of character.borrowedRig?.parts ?? []) {
        const visual = resolveCharacterPartVisualSource(part);
        if (visual.kind === 'image') collectAsset(visual.assetId, 'image', charLabel);
      }
      // R010: Collect any project-level UniversalMotionAsset referenced by this Character's
      // universalMotionMappings so cross-project import preserves independent universal motions!
      for (const mapping of [...character.universalMotionMappings ?? [], ...character.universalMotionActionSources ?? []]) {
        const isBuiltin = BUILTIN_UNIVERSAL_MOTIONS.some(
          (b) => b.id === mapping.universalMotionId || b.builtInKey === mapping.universalMotionId,
        );
        if (!isBuiltin) {
          if (sourceProject.universalMotions?.some((m) => m.id === mapping.universalMotionId)) {
            collectedUniversalMotionIds.add(mapping.universalMotionId);
          }
        }
      }
      if (character.mode === 'adaptive-parts' && character.riglessAppearance) collectAsset(character.riglessAppearance.assetId, 'image', charLabel);
      if (character.mouthOpenAssetId) {
        collectAsset(character.mouthOpenAssetId, 'image', charLabel);
      }
      if (character.mouthOpenVisualSource) {
        collectAnimation(character.mouthOpenVisualSource.animationId, charLabel);
      }
    } else {
      if (character.baseAssetId) {
        collectAsset(character.baseAssetId, 'image', charLabel);
      }
      if (character.mode === 'composite') {
        collectAsset(character.bodyAssetId, 'image', charLabel);
        if (character.head) {
          collectAsset(character.head.assetId, 'image', charLabel);
        }
      }
      for (const expression of character.expressions) {
        if (expression.visualSource) {
          collectAnimation(expression.visualSource.animationId, charLabel);
        } else if (expression.assetId) {
          collectAsset(expression.assetId, 'image', charLabel);
        }
      }
      if (character.mouthOpenAssetId) {
        collectAsset(character.mouthOpenAssetId, 'image', charLabel);
      }
      if (character.mouthOpenVisualSource) {
        collectAnimation(character.mouthOpenVisualSource.animationId, charLabel);
      }
    }
  };

  const collectShotLayerSource = (source: Shot['layers'][number]['source'], owner: string) => {
    if (source.kind === 'asset') collectAsset(source.assetId, 'image', owner);
    else if (source.kind === 'video') {
      collectAsset(source.assetId, 'video', owner);
      if (source.audioAssetId) collectAsset(source.audioAssetId, 'audio', owner);
    } else if (source.kind === 'animation') collectAnimation(source.animationId, owner);
    else if (source.kind === 'composition') collectComposition(source.compositionId, owner);
    else if (source.kind === 'character') {
      collectedTemplateCharacterIds.add(source.characterId);
      collectCharacter(source.characterId);
    }
  };

  const collectScene = (id: string) => {
    if (collectedSharedSceneIds.has(id)) return;
    const scene = scenesById.get(id);
    if (!scene) { issues.push('所选共享布景在来源工程中不存在。'); return; }
    collectedSharedSceneIds.add(id);
    for (const member of scene.members) collectShotLayerSource(member.source, `共享布景“${scene.name}”`);
  };

  const collectComposition = (id: string, owner: string) => {
    if (collectedCompositions.has(id)) return;
    const row = compositionById.get(id);
    if (!row) { issues.push(`${owner}引用的合成不存在（${id}）。`); return; }
    collectedCompositions.add(id);
    collectShotTemplate(id, false, undefined, row);
  };

  const collectShotTemplate = (templateId: string, whole = false,
    edits?: WholeShotOverrides, composition?: CompositionDefinition): void => {
    const key = `${composition ? 'composition' : whole ? 'whole-shot' : 'shot-template'}:${templateId}`;
    if (visited.has(key)) return;
    visited.add(key);

    const authored = whole ? shotsById.get(templateId) : undefined;
    if (whole && !authored) {
      issues.push('所选完整镜头在来源项目中不存在。');
      return;
    }
    let template: ShotSource | undefined;
    let alternates: ReturnType<typeof alternateShotTakes> = [];
    try {
      if (authored) alternates = alternateShotTakes(sourceProject, authored);
      template = composition ? { id: composition.id, name: composition.name, snapshot: composition.content } : authored ? { id: authored.id, name: authored.name,
        snapshot: applyWholeShotOverrides(sourceProject, authored, edits) } : shotTemplatesById.get(templateId);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : '无法替换来源镜头的对白。');
      return;
    }
    if (!template) {
      issues.push('所选镜头模板在来源项目中不存在');
      return;
    }
    const templateLabel = `${composition ? '合成' : whole ? '完整镜头' : '镜头模板'}“${template.name}”`;
    if (!composition) (whole ? collectedWholeShotIds : collectedShotTemplateIds).push(template.id);
    const linkedShot = composition?.content ?? authored;
    if (linkedShot?.sharedSceneLink) {
      const link = linkedShot.sharedSceneLink;
      const scene = scenesById.get(link.sharedSceneId);
      const memberIds = new Set(scene?.members.map(member => member.memberId));
      const layerIds = new Set(linkedShot.layers.map(layer => layer.id));
      if (!scene || Object.entries(link.memberLayerIds).some(([id, layer]) => !memberIds.has(id) || !layerIds.has(layer))
        || Object.keys(link.memberOverrides).some(id => !memberIds.has(id))) {
        issues.push(`${templateLabel}引用的共享布景或实例关系已失效。`);
        return;
      }
      collectScene(scene.id);
    }
    for (const { snapshot, label } of [
      { snapshot: template.snapshot, label: templateLabel },
      ...alternates.map(take => ({ snapshot: take.shot, label: `${templateLabel}的方案“${take.name}”` })),
    ]) {
      for (const layer of snapshot.layers) {
        collectShotLayerSource(layer.source, label);
        const particle = layer.particleEmitter?.appearance;
        if (particle?.kind === 'sequence') for (const id of particle.assetIds) collectAsset(id, 'image', label);
        if (particle?.kind === 'graphic') collectAnimation(particle.animationId, label);
        for (const value of Object.values(layer.compositionOverrides ?? {})) if (value.kind === 'actor') {
          collectedTemplateCharacterIds.add(value.characterId);
          collectCharacter(value.characterId);
        }
        for (const record of parkedRigRecords(layer)) {
          for (const id of Object.values(record.registeredPartImages ?? {})) collectAsset(id, 'image', label);
          if (record.sourceCharacterId && charactersById.has(record.sourceCharacterId)) {
            collectedTemplateCharacterIds.add(record.sourceCharacterId);
            collectCharacter(record.sourceCharacterId);
          }
        }
        for (const visual of layerPartVisualSources(layer)) {
          if (visual.kind === 'image') collectAsset(visual.assetId, 'image', label);
          else collectAnimation(visual.animationId, label);
        }
        for (const assetId of layerAppearanceAssetIds(layer.characterAppearance)) collectAsset(assetId, 'image', label);
        if (layer.shotMotion?.graphicBasis) collectAnimation(layer.shotMotion.graphicBasis.animationId, label);
      }
      if ((whole || composition) && snapshot.recurringRules?.length) {
        const layersById = new Map(snapshot.layers.map(layer => [layer.id, layer]));
        for (const rule of snapshot.recurringRules) {
          const layer = layersById.get(rule.layerId);
          const character = layer?.source.kind === 'character' ? charactersById.get(layer.source.characterId) : undefined;
          const ruleLabel = `${label}的周期表演规则“${rule.name}”（${rule.id}）`;
          const alternative = '请在来源镜头修复该规则，或跳过这个镜头。';
          if (!character) {
            issues.push(`${ruleLabel}的目标角色图层无效（${rule.layerId}）。${alternative}`);
            continue;
          }
          const missingExpression = [rule.expressionId, rule.returnExpressionId].find(id =>
            id && !character.expressions?.some(expression => expression.id === id));
          if (missingExpression) {
            issues.push(`${ruleLabel}引用了该角色不存在的表情（${missingExpression}）。${alternative}`);
          }
          if (rule.actionId) {
            const action: CharacterAction | undefined = character.actions?.find(candidate => candidate.id === rule.actionId);
            if (!action) {
              issues.push(`${ruleLabel}引用了该角色不存在的动作（${rule.actionId}）。${alternative}`);
            } else if ('kind' in action && action.instanceScope &&
                (purpose === 'import' || action.instanceScope.layerId !== rule.layerId)) {
              // The import's action map can fall back to a shared origin for
              // placements; doing that for an editable rule could change its behavior.
              issues.push(`${ruleLabel}使用了无法原样复制的实例私有动作“${action.name}”。请改用共享动作，或跳过这个镜头。`);
            }
          }
        }
      }
      const events = [...snapshot.timelineEvents, ...(snapshot.retainedBeyondDuration?.timelineEvents ?? [])];
      for (const event of events) {
        if (event.type === 'graphic-frame' || event.type === 'graphic-playback') {
          collectAnimation(event.animationId, label);
        }
      }
      for (const visual of timelinePartVisualSources(events)) {
        if (visual.kind === 'image') collectAsset(visual.assetId, 'image', label);
        else collectAnimation(visual.animationId, label);
      }
      for (const clip of [...snapshot.audioClips, ...(snapshot.retainedBeyondDuration?.audioClips ?? [])]) {
        collectAsset(clip.assetId, 'audio', label);
      }
      for (const id of retainedTemplateSkinAssets(sourceProject, snapshot)) collectAsset(id, 'image', label);
      collectSubtitleStyle(snapshot.defaultSubtitleStyleId, label);
      for (const line of snapshot.dialogues ?? []) {
        if (line.characterId) {
          collectedTemplateCharacterIds.add(line.characterId);
          collectCharacter(line.characterId);
        }
        if (line.voiceProfileId) {
          const profile = voiceProfilesById.get(line.voiceProfileId);
          if (profile) collectedVoiceProfiles.set(profile.id, profile);
          else issues.push(`${label}缺少对白的配音档案。`);
        }
        if (line.preparedAudio) collectAsset(line.preparedAudio.assetId, 'audio', label);
        collectSubtitleStyle(line.subtitleStyleId, label);
      }
    }
  };

  const collectSubtitleStyle = (styleId: string, ownerLabel: string): void => {
    const key = `subtitle-style:${styleId}`;
    if (visited.has(key)) return;
    visited.add(key);
    const style = subtitleStylesById.get(styleId);
    if (!style) {
      issues.push(`${ownerLabel}引用的字幕样式不存在`);
      return;
    }
    collectedSubtitleStyles.set(style.id, style);
  };

  for (const selection of selections) {
    if (selection.kind === 'character') {
      collectCharacter(selection.id);
      // The explicit standalone character package retains all its voice choices;
      // a shot dependency keeps only its existing default and used line voices.
      if (collectedCharacters.has(selection.id)) for (const profile of voiceProfilesById.values()) {
        if (profile.characterId !== selection.id || visited.has(`voiceProfile:${profile.id}`)) continue;
        visited.add(`voiceProfile:${profile.id}`);
        collectedVoiceProfiles.set(profile.id, profile);
      }

    } else if (selection.kind === 'animation') {
      collectAnimation(selection.id, '所选素材');
    } else if (selection.kind === 'image') {
      collectAsset(selection.id, 'image', '所选图片');
    } else if (selection.kind === 'audio') {
      collectAsset(selection.id, 'audio', '所选声音');
    } else if (selection.kind === 'shot-template') {
      collectShotTemplate(selection.id);
    } else if (selection.kind === 'whole-shot') {
      collectShotTemplate(selection.id, true, selection);
    } else if (selection.kind === 'composition') {
      collectComposition(selection.id, '所选资源');
    } else if (selection.kind === 'shared-scene') {
      collectScene(selection.id);
    } else if (selection.kind === 'character-pose' || selection.kind === 'character-skin') {
      const resource = findActorResource(sourceProject, selection.kind, selection.id);
      if (!resource) issues.push('找不到唯一的来源姿态或皮肤。');
      else if (resource.kind === 'character-skin') for (const id of layerAppearanceAssetIds(resource.definition))
        collectAsset(id, 'image', resource.definition.name);
    } else if (selection.kind === 'character-action') {
      const action = sharedAction(sourceProject, selection.id);
      if (!action) issues.push('所选共享角色动作不存在或身份不唯一');
      else if (!('kind' in action)) {
        if (selection.motionOnly) issues.push('这个动作已包含原画，单借动作请选分件表演。');
        else collectAnimation(action.animationId, action.name);
      }
    } else if (selection.kind === 'motion-preset') {
      collectMotionPreset(selection.id, '所选资源');
    } else if (selection.kind === 'action-recipe') {
      const recipe = actionRecipes.get(selection.id);
      if (!recipe) {
        issues.push(`所选表演配方不存在：${selection.id}`);
        continue;
      }
      collectedRecipeIds.add(recipe.id);
      for (const step of recipe.steps) {
        if (step.kind === 'motion') collectMotionPreset(step.presetId, `表演配方“${recipe.name}”`);
      }
      for (const asset of ensembleRecipeAssetDependencies(recipe.ensemble))
        collectAsset(asset.id, asset.kind, `多人表演配方“${recipe.name}”`);
    } else if (selection.kind === 'animation-segment') {
      const segment = sourceProject.animationSegments?.find(item => item.id === selection.id);
      const source = segment && animationsById.get(segment.animationId);
      if (!segment || !source || segment.range.lastFrame >= resolveFlaGraphicPreviewTimeline(source, true).totalFrames) {
        issues.push('所选动画片段的源动画不存在或帧范围已经失效。');
        continue;
      }
      collectedSegmentIds.add(segment.id);
      collectAnimation(source.id, `片段“${segment.name}”`);
    } else if (selection.kind === 'universal-motion') {
      const motion = sourceProject.universalMotions?.find((m) => m.id === selection.id);
      if (!motion) {
        issues.push(`所选通用动作不存在：${selection.id}`);
        continue;
      }
      collectedUniversalMotionIds.add(motion.id);
    }
  }

  return {
    characters: [...collectedCharacters.values()],
    animations: [...collectedAnimations.values()],
    assets: [...collectedAssets.values()],
    voiceProfiles: [...collectedVoiceProfiles.values()],
    subtitleStyles: [...collectedSubtitleStyles.values()],
    shotTemplateIds: collectedShotTemplateIds,
    ...(collectedWholeShotIds.length ? { wholeShotIds: collectedWholeShotIds } : {}),
    ...(collectedCompositions.size ? { compositionIds: [...collectedCompositions] } : {}),
    ...(collectedSharedSceneIds.size ? { sharedSceneIds: [...collectedSharedSceneIds] } : {}),
    ...(collectedSegmentIds.size ? { animationSegmentIds: [...collectedSegmentIds] } : {}),
    ...(collectedPresetIds.size ? { motionPresetIds: [...collectedPresetIds] } : {}),
    ...(collectedRecipeIds.size ? { actionRecipeIds: [...collectedRecipeIds] } : {}),
    ...(collectedUniversalMotionIds.size ? { universalMotionIds: [...collectedUniversalMotionIds] } : {}),
    templateCharacterIds: [...collectedTemplateCharacterIds],
    assetIds: [...collectedAssets.keys()],
    animationIds: [...collectedAnimations.keys()],
    characterIds: [...collectedCharacters.keys()],
    voiceProfileIds: [...collectedVoiceProfiles.keys()],
    subtitleStyleIds: [...collectedSubtitleStyles.keys()],
    issues,
  };
}

type ShotAssetClosure = { readonly assetIds: ReadonlySet<string>; readonly issueCount: number };
const shotDependencyCatalogs = new WeakMap<Project, ResourceClosureCatalogs>();
const latestShotAssets = new WeakMap<Shot, {
  projectId: string;
  inputs: readonly (WeakRef<object> | undefined)[];
  purpose: 'import' | 'delivery';
  closure: ShotAssetClosure;
}>();

/**
 * Structural whole-Shot dependencies of an immutable editor snapshot. Known
 * but not transferable assets still impact the Shot; unresolved branches are
 * disclosed as issues. This is not evidence of visible pixels.
 */
export function projectShotAssetClosure(project: Project, shotId: string, purpose: 'import' | 'delivery' = 'import'): ShotAssetClosure | undefined {
  let catalogs = shotDependencyCatalogs.get(project);
  if (!catalogs) {
    catalogs = createResourceClosureCatalogs(project);
    shotDependencyCatalogs.set(project, catalogs);
  }
  const shot = catalogs.shotsById.get(shotId);
  if (!shot) return undefined;
  const sources: (object | undefined)[] = [project.assets, project.animations, project.characters,
    project.voiceProfiles, project.subtitleStyles, project.sharedScenes];
  const previous = latestShotAssets.get(shot);
  if (previous?.projectId === project.id && previous.purpose === purpose && previous.inputs.every((ref, index) =>
    ref ? sources[index] !== undefined && ref.deref() === sources[index] : sources[index] === undefined)) {
    return previous.closure;
  }
  const assetIds = new Set<string>();
  const result = collectResourceClosure(project, [{ kind: 'whole-shot', id: shotId }], catalogs,
    asset => assetIds.add(asset.id), purpose);
  const closure = { assetIds, issueCount: result.issues.length };
  latestShotAssets.set(shot, {
    purpose,
    projectId: project.id,
    inputs: sources.map(source => source ? new WeakRef(source) : undefined),
    closure,
  });
  return closure;
}

/**
 * Builds the selectable catalog from a read-only source project, evaluating each
 * item independently so partial unsupported items are reported without blocking
 * valid selectable items.
 */
export function buildProjectResourceImportCatalog(
  sourceProject: Project,
  targetProject: Project,
  includeActions = false,
  includeWholeShots = false,
): ProjectResourceImportCatalogItem[] {
  const targetCharacterNames = new Set(
    targetProject.characters.map((character) =>
      normalizeResourceName(character.name),
    ),
  );
  const targetAnimationNames = new Set(
    targetProject.animations.map((animation) =>
      normalizeResourceName(animation.name),
    ),
  );
  const targetShotNames = new Set(
    targetProject.shots.map((shot) => normalizeResourceName(shot.name)),
  );

  const items: ProjectResourceImportCatalogItem[] = [];
  let catalogs: ResourceClosureCatalogs | undefined;
  const collect = (selections: ProjectResourceImportSelection[]) =>
    collectResourceClosure(sourceProject, selections, catalogs ??= createResourceClosureCatalogs(sourceProject));
  if (includeActions) for (const owner of sourceProject.characters) {
    for (const action of owner.actions ?? []) {
      if ('instanceScope' in action && action.instanceScope) continue;
      const closure = collect([{ kind: 'character-action', id: action.id }]);
      items.push({ kind: 'character-action', id: action.id, name: action.name, sourceCharacterId: owner.id,
        requiredPartIds: actionParts(action), requiredBoneIds: actionBones(action),
        ...(owner.mode === 'adaptive-parts' ? {
          sourcePartNames: Object.fromEntries(owner.parts.filter(part => actionParts(action).includes(part.partId))
            .map(part => [part.partId, part.displayName ?? part.source.sourceId])),
          sourceBoneNames: Object.fromEntries((owner.bones ?? []).filter(bone => actionBones(action).includes(bone.id))
            .map(bone => [bone.id, bone.name ?? bone.id])),
        } : {}), dependencyAssetCount: closure.assets.length,
        dependencyAnimationCount: closure.animations.length, hasNameConflict: false,
        supported: !closure.issues.length, ...(closure.issues.length ? { reason: closure.issues[0] } : {}) });
    }
  }

  if (includeActions) for (const item of nativeActorResources(sourceProject)) {
    const { id, name } = item.definition;
    const closure = collect([{ kind: item.kind, id }]);
    const reason = closure.issues[0];
    items.push({ kind: item.kind, id, name, sourceCharacterId: item.actor.id, mode: item.actor.mode,
      ...actorResourceRequiredSlots(item), dependencyAssetCount: closure.assets.length, dependencyAnimationCount: 0,
      hasNameConflict: false, supported: reason === undefined, ...(reason ? { reason } : {}) });
  }

  for (const character of sourceProject.characters) {
    const closure = collect([
      { kind: 'character', id: character.id },
    ]);
    const reason = closure.issues[0];
    items.push({
      id: character.id,
      kind: 'character',
      name: character.name,
      mode: character.mode,
      dependencyAssetCount: closure.assets.length,
      dependencyAnimationCount: closure.animations.length,
      hasNameConflict: targetCharacterNames.has(
        normalizeResourceName(character.name),
      ),
      supported: reason === undefined,
      ...(reason ? { reason } : {}),
    });
  }

  for (const animation of sourceProject.animations) {
    const closure = collect([
      { kind: 'animation', id: animation.id },
    ]);
    const reason = closure.issues[0];
    items.push({
      id: animation.id,
      kind: 'animation',
      name: animation.name,
      animationKind: isFlaGraphicDefinition(animation)
        ? 'fla-graphic'
        : 'frame-sequence',
      dependencyAssetCount: closure.assets.length,
      dependencyAnimationCount: Math.max(0, closure.animations.length - 1),
      hasNameConflict: targetAnimationNames.has(
        normalizeResourceName(animation.name),
      ),
      supported: reason === undefined,
      ...(reason ? { reason } : {}),
    });
  }

  for (const asset of sourceProject.assets) {
    if (asset.kind !== 'image' && asset.kind !== 'audio') continue;
    // Internal FLA Graphic frames and other structured images stay with their owner.
    if (asset.kind === 'image' && (asset.flaGraphicFrame || asset.usage !== 'background' && asset.usage !== 'prop')) continue;
    const unsupported = isAssetSupportedForCrossProjectImport(asset);
    items.push({
      id: asset.id,
      kind: asset.kind,
      name: asset.name,
      ...(asset.kind === 'image' ? { usage: asset.usage } : {}),
      dependencyAssetCount: 1,
      dependencyAnimationCount: 0,
      hasNameConflict: false,
      supported: unsupported === null,
      ...(unsupported ? { reason: unsupported } : {}),
    });
  }

  const targetSceneNames = new Set((targetProject.sharedScenes ?? []).map(scene => normalizeResourceName(scene.name)));
  for (const scene of sourceProject.sharedScenes ?? []) {
    const closure = collect([{ kind: 'shared-scene', id: scene.id }]);
    const reason = closure.issues[0];
    items.push({ id: scene.id, kind: 'shared-scene', name: scene.name, dependencyAssetCount: closure.assets.length,
      dependencyAnimationCount: closure.animations.length, hasNameConflict: targetSceneNames.has(normalizeResourceName(scene.name)),
      supported: reason === undefined, ...(reason ? { reason } : {}) });
  }

  const presetNames = new Set((targetProject.userMotionPresets ?? []).map(item => normalizeResourceName(item.name)));
  for (const preset of sourceProject.userMotionPresets ?? []) {
    items.push({ id: preset.id, kind: 'motion-preset', name: preset.name, dependencyAssetCount: 0,
      dependencyAnimationCount: 0, hasNameConflict: presetNames.has(normalizeResourceName(preset.name)), supported: true });
  }
  const recipeNames = new Set((targetProject.actionRecipes ?? []).map(item => normalizeResourceName(item.name)));
  const sourcePresetIds = new Set((sourceProject.userMotionPresets ?? []).map(item => item.id));
  for (const recipe of sourceProject.actionRecipes ?? []) {
    const dependencies = new Set(recipe.steps.flatMap(step => step.kind === 'motion' ? [step.presetId] : []));
    const missing = [...dependencies].find(id => !sourcePresetIds.has(id));
    const assetDependencies = ensembleRecipeAssetDependencies(recipe.ensemble);
    const missingAsset = assetDependencies.find(dep => !sourceProject.assets.some(asset => asset.id === dep.id && asset.kind === dep.kind));
    const requiredTargetBindingCount = recipe.ensemble?.roles.length ?? recipe.steps.filter(step => step.kind === 'expression' || step.kind === 'action').length;
    items.push({ id: recipe.id, kind: 'action-recipe', name: recipe.name, dependencyAssetCount: assetDependencies.length,
      dependencyAnimationCount: 0, dependencyMotionPresetCount: dependencies.size, requiredTargetBindingCount,
      hasNameConflict: recipeNames.has(normalizeResourceName(recipe.name)), supported: !missing && !missingAsset,
      ...(missing ? { reason: `引用的运动预设不存在：${missing}` } : missingAsset ? { reason: `引用的表演素材不存在：${missingAsset.id}` } : {}) });
  }
  const targetUniversalMotionNames = new Set(
    (targetProject.universalMotions ?? []).map((item) => normalizeResourceName(item.name)),
  );
  for (const motion of sourceProject.universalMotions ?? []) {
    items.push({
      id: motion.id,
      kind: 'universal-motion',
      name: motion.name,
      dependencyAssetCount: 0,
      dependencyAnimationCount: 0,
      durationMs: motion.durationMs,
      hasNameConflict: targetUniversalMotionNames.has(normalizeResourceName(motion.name)),
      supported: true,
    });
  }

  const segmentNames = new Set((targetProject.animationSegments ?? []).map(item => normalizeResourceName(item.name)));
  for (const segment of sourceProject.animationSegments ?? []) {
    const closure = collect([{ kind: 'animation-segment', id: segment.id }]);
    const reason = closure.issues[0];
    items.push({
      id: segment.id, kind: 'animation-segment', name: segment.name, dependencyAssetCount: closure.assets.length,
      dependencyAnimationCount: closure.animations.length, hasNameConflict: segmentNames.has(normalizeResourceName(segment.name)),
      supported: reason === undefined, ...(reason ? { reason } : {}),
    });
  }

  const compositionNames = new Set(targetProject.compositions?.map(row => normalizeResourceName(row.name)));
  for (const row of sourceProject.compositions ?? []) {
    const closure = collect([{ kind: 'composition', id: row.id }]);
    const reason = closure.issues[0] ?? (sourceProject.fps === targetProject.fps ? undefined : '可编辑合成要求来源和目标帧率一致。');
    items.push({ kind: 'composition', id: row.id, name: row.name, supported: !reason,
      dependencyAssetCount: closure.assets.length, dependencyAnimationCount: closure.animations.length,
      hasNameConflict: compositionNames.has(normalizeResourceName(row.name)), ...(reason ? { reason } : {}),
      durationMs: row.content.durationMs, layerCount: row.content.layers.length, audioClipCount: row.content.audioClips.length });
  }

  if (includeWholeShots) for (const shot of sourceProject.shots) {
    const closure = collect([{ kind: 'whole-shot', id: shot.id }]);
    const reason = closure.issues[0] ?? (matchesWholeShotStage(sourceProject, targetProject) ? undefined : '完整镜头要求相同舞台尺寸和帧率。');
    items.push({ kind: 'whole-shot', id: shot.id, name: shot.name, supported: !reason,
      dependencyAssetCount: closure.assets.length, dependencyAnimationCount: closure.animations.length,
      hasNameConflict: targetShotNames.has(normalizeResourceName(shot.name)),
      ...(reason ? { reason } : {}), durationMs: shot.durationMs, layerCount: shot.layers.length, audioClipCount: shot.audioClips.length });
  }

  for (const template of sourceProject.shotTemplates ?? []) {
    const closure = collect([
      { kind: 'shot-template', id: template.id },
    ]);
    const reason = closure.issues[0];
    items.push({
      id: template.id,
      kind: 'shot-template',
      name: template.name,
      dependencyAssetCount: closure.assets.length,
      dependencyAnimationCount: closure.animations.length,
      hasNameConflict: targetShotNames.has(
        normalizeResourceName(`${template.name} 镜头`),
      ),
      supported: reason === undefined,
      ...(reason ? { reason } : {}),
      durationMs: template.snapshot.durationMs,
      layerCount: template.snapshot.layers.length,
      audioClipCount: template.snapshot.audioClips.length,
    });
  }

  return items;
}

export interface EffectiveImportScope {
  readonly charactersToCreate: Character[];
  readonly animationsToCreate: ProjectAnimationDefinition[];
  readonly assetsToTransfer: Asset[];
  readonly voiceProfilesToCreate: VoiceProfile[];
  readonly subtitleStylesToCreate: SubtitleStyle[];
}

function collectCharacterDirectAssetIds(
  character: Character,
  out: Set<string>,
  appearanceOnly = false,
): void {
  if (!appearanceOnly && character.mode !== 'composite') for (const skin of character.skins ?? []) {
    for (const assetId of layerAppearanceAssetIds(skin)) out.add(assetId);
  }
  for (const pose of character.mouthPoseSet?.poses ?? []) {
    if (pose.source.kind === 'image') out.add(pose.source.assetId);
  }
  if (character.mode === 'adaptive-parts') {
    for (const part of character.parts) {
      const vs = resolveCharacterPartVisualSource(part);
      if (vs.kind === 'image') {
        out.add(vs.assetId);
        if (!appearanceOnly && part.autoRigBaseline?.originalAssetId) out.add(part.autoRigBaseline.originalAssetId);
      }
    }
    for (const expression of character.expressions ?? []) {
      if (!expression.visualSource && expression.assetId) {
        out.add(expression.assetId);
      }
    }
    if (character.mode === 'adaptive-parts' && character.riglessAppearance) out.add(character.riglessAppearance.assetId);
    for (const part of appearanceOnly ? [] : (character.borrowedRig?.parts ?? [])) {
      const visual = resolveCharacterPartVisualSource(part);
      if (visual.kind === 'image') out.add(visual.assetId);
    }
    if (character.mouthOpenAssetId) out.add(character.mouthOpenAssetId);
  } else {
    if (character.baseAssetId) out.add(character.baseAssetId);
    if (character.mode === 'composite') {
      out.add(character.bodyAssetId);
      if (character.head) out.add(character.head.assetId);
    }
    for (const expression of character.expressions) {
      if (!expression.visualSource && expression.assetId) {
        out.add(expression.assetId);
      }
    }
    if (character.mouthOpenAssetId) out.add(character.mouthOpenAssetId);
  }
}

function collectCharacterDirectAnimationIds(
  character: Character,
  out: Set<string>,
  appearanceOnly = false,
): void {
  if (character.talkingAnimationId) out.add(character.talkingAnimationId);
  for (const source of Object.values(character.expressionTalkingSources ?? {})) {
    out.add(source.animationId);
  }
  for (const pose of character.mouthPoseSet?.poses ?? []) {
    if (pose.source.kind !== 'image') out.add(pose.source.animationId);
  }
  for (const action of appearanceOnly ? [] : (character.actions ?? [])) {
    if (!('kind' in action)) out.add(action.animationId);
  }
  if (character.mode === 'adaptive-parts') {
    for (const part of character.parts) {
      const vs = resolveCharacterPartVisualSource(part);
      if (vs.kind !== 'image') out.add(vs.animationId);
    }
    for (const expression of character.expressions ?? []) {
      if (expression.visualSource) out.add(expression.visualSource.animationId);
    }
    if (character.mouthOpenVisualSource) {
      out.add(character.mouthOpenVisualSource.animationId);
    }
  } else {
    for (const expression of character.expressions) {
      if (expression.visualSource) out.add(expression.visualSource.animationId);
    }
    if (character.mouthOpenVisualSource) {
      out.add(character.mouthOpenVisualSource.animationId);
    }
  }
}

/** Appearance inputs pinned by a performance review; standalone Action imports stay track-only. */
export function collectPerformanceAppearanceSources(project: Project, actor: Character, shot: Shot,
  layer: Shot['layers'][number], startMs: number, endMs: number) {
  const assets = new Set<string>();
  const animations = new Set<string>();
  const boundaries = new Set([startMs]);
  const attachmentEvents: Extract<Shot['timelineEvents'][number], { type: 'character-part-attachment' }>[] = [];
  const skinEvents: Extract<Shot['timelineEvents'][number], { type: 'character-skin' }>[] = [];
  for (const event of shot.timelineEvents) {
    if (event.layerId !== layer.id || event.startMs >= endMs) continue;
    if (event.type === 'character-part-attachment') attachmentEvents.push(event);
    if (event.type === 'character-skin') skinEvents.push(event);
    if ((event.type === 'character-skin' || event.type === 'character-part-attachment') && event.startMs > startMs) {
      boundaries.add(event.startMs);
    }
  }
  const schedule = [];
  let previous = '';
  for (const at of [...boundaries].sort((left, right) => left - right)) {
    const skinId = resolveActiveSkinIdAtTime(actor, layer, skinEvents, at);
    const active = resolveLayerCharacter(project, layer, skinId);
    if (!active) continue;
    const visuals = [];
    if (active.mode === 'adaptive-parts') {
      const protectedParts = characterBoneProtectedPartIds(active);
      const attachments = resolveCharacterPartAttachmentsAtTime(attachmentEvents, layer.id, at);
      for (const part of active.parts) {
        if (protectedParts.has(part.partId) || (!layer.characterPartOverrides?.[part.partId]?.visual &&
            attachments.get(part.partId)?.attachment.kind !== 'source')) continue;
        const { visual } = resolveCharacterPartInstanceVisualSelection(project, layer, active, part.partId, attachments.get(part.partId));
        if (visual) visuals.push({ partId: part.partId, visual });
      }
    }
    const state = { skinId, visuals };
    const signature = JSON.stringify(state);
    if (signature === previous) continue;
    previous = signature;
    schedule.push({ at, ...state });
    const collectVisual = (source: CharacterPartVisualSource) => {
      if (source.kind === 'image') assets.add(source.assetId);
      else animations.add(source.animationId);
    };
    for (const { visual } of visuals) collectVisual(visual.source);
    const replaced = new Set(visuals.map(item => item.partId));
    for (const basis of layer.shotMotion?.adaptiveBasis?.parts ?? []) {
      if (!replaced.has(basis.target.partId)) collectVisual(basis.visualSource);
    }
    const visibleBasis = active.mode === 'adaptive-parts' && replaced.size
      ? { ...active, parts: active.parts.filter(part => !replaced.has(part.partId)) } : active;
    collectCharacterDirectAssetIds(visibleBasis, assets, true);
    collectCharacterDirectAnimationIds(visibleBasis, animations, true);
  }
  return { assets, animations, schedule };
}

interface TemplateDirectDependencyIds {
  readonly assetIds: Set<string>;
  readonly animationIds: Set<string>;
  readonly subtitleStyleIds: Set<string>;
}

/**
 * Collects only the ids a selected template snapshot directly references,
 * including Layer-owned frozen and instance visuals. Transitive Graphic-frame assets are
 * expanded later through the regular animation closure.
 */
function collectTemplateDirectDependencyIds(
  sourceProject: Project,
  templateIds: readonly string[],
  wholeShotIds: readonly string[] = [],
  compositionIds: readonly string[] = [],
  selections: readonly ProjectResourceImportSelection[] = [],
): TemplateDirectDependencyIds {
  const assetIds = new Set<string>();
  const animationIds = new Set<string>();
  const subtitleStyleIds = new Set<string>();
  const collectSource = (source: Shot['layers'][number]['source']) => {
    if (source.kind === 'asset' || source.kind === 'video') assetIds.add(source.assetId);
    if (source.kind === 'video' && source.audioAssetId) assetIds.add(source.audioAssetId);
    if (source.kind === 'animation') animationIds.add(source.animationId);
  };
  const scenes = new Map(sourceProject.sharedScenes?.map(scene => [scene.id, scene]));
  for (const selection of selections) if (selection.kind === 'shared-scene') {
    for (const member of scenes.get(selection.id)?.members ?? []) collectSource(member.source);
  }
  const edited = new Map(selections.filter(item => item.kind === 'whole-shot').map(item => [item.id, item]));
  for (const template of shotSources(sourceProject, templateIds, wholeShotIds, compositionIds)) {
    const snapshot = template.authored
      ? applyWholeShotOverrides(sourceProject, template.authored, edited.get(template.id)) : template.snapshot;
    const alternates = template.authored ? alternateShotTakes(sourceProject, template.authored) : [];
    for (const content of [snapshot, ...alternates.map(take => take.shot)]) {
      const link = content.sharedSceneLink;
      if (link) for (const member of scenes.get(link.sharedSceneId)?.members ?? []) collectSource(member.source);
      for (const layer of content.layers) {
        collectSource(layer.source);
        const particle = layer.particleEmitter?.appearance;
        if (particle?.kind === 'sequence') for (const id of particle.assetIds) assetIds.add(id);
        if (particle?.kind === 'graphic') animationIds.add(particle.animationId);
        for (const assetId of layerAppearanceAssetIds(layer.characterAppearance)) assetIds.add(assetId);
        for (const record of parkedRigRecords(layer)) {
          for (const id of Object.values(record.registeredPartImages ?? {})) assetIds.add(id);
        }

        for (const visual of layerPartVisualSources(layer)) {
          if (visual.kind === 'image') assetIds.add(visual.assetId);
          else animationIds.add(visual.animationId);
        }
      }
      const events = [...content.timelineEvents, ...(content.retainedBeyondDuration?.timelineEvents ?? [])];
      for (const event of events) {
        if (event.type === 'graphic-frame' || event.type === 'graphic-playback') animationIds.add(event.animationId);
      }
      for (const visual of timelinePartVisualSources(events)) {
        if (visual.kind === 'image') assetIds.add(visual.assetId);
        else animationIds.add(visual.animationId);
      }
      for (const clip of [...content.audioClips, ...(content.retainedBeyondDuration?.audioClips ?? [])]) {
        assetIds.add(clip.assetId);
      }
      for (const id of retainedTemplateSkinAssets(sourceProject, content)) assetIds.add(id);
      subtitleStyleIds.add(content.defaultSubtitleStyleId);
      for (const line of content.dialogues ?? []) {
        subtitleStyleIds.add(line.subtitleStyleId);
        if (line.preparedAudio) assetIds.add(line.preparedAudio.assetId);
      }
    }
  }
  return { assetIds, animationIds, subtitleStyleIds };
}

/**
 * Computes the exact subset of closure definitions and assets that still need
 * to be newly created/transferred once explicit definition reuse choices are applied.
 */
export function collectEffectiveImportScope(
  sourceProject: Project,
  selections: readonly ProjectResourceImportSelection[],
  closure: ProjectResourceImportClosure,
  reusedAnimations: ReadonlyMap<string, ProjectResourceReusableDefinition> = new Map(),
  reusedCharacters: ReadonlyMap<string, ProjectResourceReusableDefinition> = new Map(),
): EffectiveImportScope {
  const templateIds = selections.flatMap((selection) =>
    selection.kind === 'shot-template' ? [selection.id] : [],
  );
  const templateDependencies = collectTemplateDirectDependencyIds(
    sourceProject,
    templateIds,
    closure.wholeShotIds,
    closure.compositionIds,
    selections,
  );
  // Only characters directly referenced by a template must be copied; an
  // unrelated explicitly reused character in the same batch keeps its reuse.
  const templateCharacterIds = new Set(closure.templateCharacterIds);
  const effectiveReusedCharacters = new Map(
    [...reusedCharacters].filter(
      ([sourceId]) => !templateCharacterIds.has(sourceId),
    ),
  );
  const charactersToCreate = closure.characters.filter(
    (character) => !effectiveReusedCharacters.has(character.id),
  );
  const neededAnimIds = new Set<string>();
  for (const selection of selections) {
    if (selection.kind === 'character-action') {
      const action = sharedAction(sourceProject, selection.id);
      if (action && !('kind' in action) && !reusedAnimations.has(action.animationId)) neededAnimIds.add(action.animationId);
    }
    if (selection.kind === 'animation' && !reusedAnimations.has(selection.id)) {
      neededAnimIds.add(selection.id);
    }
  }
  const importedSegmentIds = new Set(closure.animationSegmentIds ?? []);
  for (const segment of sourceProject.animationSegments ?? []) {
    if (importedSegmentIds.has(segment.id) && !reusedAnimations.has(segment.animationId)) neededAnimIds.add(segment.animationId);
  }
  for (const animationId of templateDependencies.animationIds) {
    if (!reusedAnimations.has(animationId)) {
      neededAnimIds.add(animationId);
    }
  }
  for (const character of charactersToCreate) {
    const directAnimIds = new Set<string>();
    collectCharacterDirectAnimationIds(character, directAnimIds);
    for (const animId of directAnimIds) {
      if (!reusedAnimations.has(animId)) {
        neededAnimIds.add(animId);
      }
    }
  }
  const animationsToCreate = closure.animations.filter((animation) =>
    neededAnimIds.has(animation.id),
  );

  const neededAssetIds = new Set<string>();
  for (const selection of selections) {
    if (selection.kind === 'image' || selection.kind === 'audio') {
      neededAssetIds.add(selection.id);
    } else if (selection.kind === 'character-skin') {
      const item = findActorResource(sourceProject, selection.kind, selection.id);
      if (item?.kind === 'character-skin') for (const id of layerAppearanceAssetIds(item.definition)) neededAssetIds.add(id);
    }
  }
  const importedRecipeIds = new Set(closure.actionRecipeIds ?? []);
  for (const recipe of sourceProject.actionRecipes ?? []) {
    if (!importedRecipeIds.has(recipe.id)) continue;
    for (const dependency of ensembleRecipeAssetDependencies(recipe.ensemble)) neededAssetIds.add(dependency.id);
  }
  for (const character of charactersToCreate) {
    collectCharacterDirectAssetIds(character, neededAssetIds);
  }
  if (animationsToCreate.length > 0) {
    const animClosure = collectProjectResourceClosure(
      sourceProject,
      animationsToCreate.map((animation) => ({
        kind: 'animation' as const,
        id: animation.id,
      })),
    );
    for (const assetId of animClosure.assetIds) {
      neededAssetIds.add(assetId);
    }
  }
  for (const assetId of templateDependencies.assetIds) {
    neededAssetIds.add(assetId);
  }
  for (const asset of closure.assets) {
    if (neededAssetIds.has(asset.id) && asset.kind === 'image' && asset.derivedSource?.origin === 'expression-tone' &&
      asset.derivedSource.sourceAssetId) neededAssetIds.add(asset.derivedSource.sourceAssetId);
  }
  const assetsToTransfer = closure.assets.filter((asset) =>
    neededAssetIds.has(asset.id),
  );
  const createdCharIds = new Set(charactersToCreate.map((c) => c.id));
  const voiceProfilesToCreate = closure.voiceProfiles.filter((profile) =>
    createdCharIds.has(profile.characterId),
  );

  return {
    charactersToCreate,
    animationsToCreate,
    assetsToTransfer,
    voiceProfilesToCreate,
    subtitleStylesToCreate: closure.subtitleStyles.filter((style) =>
      templateDependencies.subtitleStyleIds.has(style.id),
    ),
  };
}

/**
 * Pure preview calculation with zero disk writes.
 */
function sharedAction(project: Project, id: string) {
  const matches = project.characters.flatMap(owner => owner.actions ?? [])
    .filter(action => action.id === id && !('instanceScope' in action && action.instanceScope));
  return matches.length === 1 ? matches[0] : undefined;
}

function actionParts(action: CharacterAction) {
  if (!('kind' in action)) return [];
  return [...new Set([...action.tracks.map(track => track.partId),
    ...(action.partPivotOffsets ?? []).map(entry => entry.partId),
    ...(action.headAnchorPartId ? [action.headAnchorPartId] : [])])];
}

function actionBones(action: CharacterAction) {
  return 'kind' in action ? [...new Set(action.boneTracks?.map(track => track.boneId) ?? [])] : [];
}

type ActionPlan = { sourceId: string; characterId: string; partMap: Record<string, string>; boneMap: Record<string, string>;
  name: string; reusedActionId?: string; gaitRhythms?: GaitRhythm[] };

function planActionImports(source: Project, target: Project, selections: readonly ProjectResourceImportSelection[],
  trackBorrowedActions: boolean, captureDefaultRhythms = true) {
  const plans: ActionPlan[] = [];
  const issues: string[] = [];
  for (const selection of selections) {
    if (selection.kind !== 'character-action') continue;
    const action = sharedAction(source, selection.id);
    const binding = selection.actionTarget;
    const owner = target.characters.find(item => item.id === binding?.characterId);
    if (!action || !binding || !owner || plans.some(plan => plan.sourceId === selection.id)) {
      issues.push('请选择唯一的共享动作和目标角色。');
      continue;
    }
    if (selection.motionOnly && !('kind' in action)) continue;
    const required = actionParts(action);
    const mapped = required.map(id => binding.partMap[id]);
    const allowed = owner.mode === 'adaptive-parts' ? new Set(owner.parts.map(part => part.partId)) : new Set<string>();
    if (owner.mode === 'adaptive-parts') for (const id of characterFaceAndMouthPartIds(owner)) allowed.delete(id);
    if (Object.keys(binding.partMap).length !== required.length || new Set(mapped).size !== required.length ||
        mapped.some(id => !id || !allowed.has(id))) {
      issues.push(`动作“${action.name}”需要逐一映射到不同的目标身体部件。`);
      continue;
    }
    const requiredBones = actionBones(action);
    const boneMap = binding.boneMap ?? Object.fromEntries(requiredBones.map(id => [id, id]));
    const targetBones = new Set(owner.mode === 'adaptive-parts' ? owner.bones?.map(bone => bone.id) : []);
    const mappedBones = requiredBones.map(id => boneMap[id]);
    if (Object.keys(boneMap).length !== requiredBones.length || new Set(mappedBones).size !== requiredBones.length ||
        mappedBones.some(id => !id || !targetBones.has(id))) {
      issues.push(`动作“${action.name}”需要逐一映射到不同的目标骨骼。`);
      continue;
    }
    const sourceOwnerId = source.characters.find(item => item.actions?.includes(action))!.id;
    const sourceHash = actionDefinitionHash(action);
    const bindingHash = actionBindingHash(binding.partMap, boneMap);
    const exactImports = trackBorrowedActions && 'kind' in action ? owner.actions?.filter(candidate => {
      const stamp = 'borrowedAction' in candidate ? candidate.borrowedAction : undefined;
      return stamp?.sourceProjectId === source.id && !stamp.sourceOccurrence && stamp.sourceActionId === action.id &&
        stamp.sourceCharacterId === sourceOwnerId && stamp.sourceDefinitionHash === sourceHash &&
        stamp.bindingHash === bindingHash &&
        stamp.targetProjectId === target.id && stamp.targetCharacterId === owner.id && stamp.targetActionId === candidate.id;
    }) ?? [] : [];
    const exactRhythm = selection.gaitRhythmSource;
    if (exactRhythm && !trackBorrowedActions) {
      issues.push('请单独借入一个动作来保存其指定落脚节奏。');
      continue;
    }
    const capture = () => {
      if (!trackBorrowedActions) return [];
      const beats = captureBorrowedGaitRhythms(source, sourceOwnerId, action.id, exactRhythm);
      // A saved landing label combines the old shot and actor names. Keep the
      // timing and stable references without carrying those names to another story.
      return selection.motionOnly
        ? beats.map(beat => ({ ...beat, label: '落脚节奏 · ' + beat.landings.length + ' 步' }))
        : beats;
    };
    const selectedRhythms = exactRhythm ? capture() : [];
    if (exactRhythm && selectedRhythms.length !== 1) {
      issues.push('指定动作实例没有可借的落脚节奏，请在来源工程核对并保存。');
      continue;
    }
    if (exactImports.length > 1) {
      issues.push(`动作“${action.name}”已有多个匹配的借入版本，请先从目标角色选择要放置的动作。`);
      continue;
    }
    if (exactImports.length === 1) {
      const reused = exactImports[0]!;
      const prior = ('borrowedAction' in reused ? reused.borrowedAction?.gaitRhythms : undefined) ?? [];
      const rhythm = selectedRhythms[0];
      const existing = rhythm && prior.find(item => sameGaitRhythmSource(item, rhythm));
      if (existing && rhythm && (existing.startFrame !== rhythm.startFrame ||
          JSON.stringify(existing.landings) !== JSON.stringify(rhythm.landings))) {
        issues.push('已借入的该动作实例节奏与当前来源不同，请保留旧版本或单独导入新动作版本。');
        continue;
      }
      const next = rhythm ? (existing ? [] : [...prior, rhythm]) : (prior.length || !captureDefaultRhythms ? [] : capture());
      if (next.length > MAX_BORROWED_GAIT_RHYTHMS) {
        issues.push('该借入动作可留存的单步节奏已满。');
        continue;
      }
      plans.push({ sourceId: action.id, characterId: owner.id, partMap: binding.partMap, boneMap,
        name: reused.name, reusedActionId: reused.id, ...(next.length ? { gaitRhythms: next } : {}) });
      continue;
    }
    const prior = plans.filter(plan => plan.characterId === owner.id);
    const names = [...(owner.actions ?? []), ...prior].map(item => normalizeResourceName(item.name));
    if (names.length >= 64) {
      issues.push('目标角色的动作数量已达上限。');
      continue;
    }
    const { name } = allocateUniqueResourceName(selection.motionOnly ? '借入动作' : action.name, new Set(names));
    const gaitRhythms = exactRhythm ? selectedRhythms : (captureDefaultRhythms ? capture() : []);
    plans.push({ sourceId: action.id, characterId: owner.id, partMap: binding.partMap, boneMap, name,
      ...(gaitRhythms.length ? { gaitRhythms } : {}) });
  }
  return { plans, issues };
}

function planActorPoseAndSkinImports(source: Project, target: Project, selections: readonly ProjectResourceImportSelection[]) {
  const plans: Array<{ resource: ActorResource; binding: ReturnType<typeof planActorResource>; name: string }> = [];
  const issues: string[] = [];
  for (const selection of selections) {
    if (selection.kind !== 'character-pose' && selection.kind !== 'character-skin') continue;
    const resource = findActorResource(source, selection.kind, selection.id);
    const targetActor = target.characters.find(actor => actor.id === selection.actionTarget?.characterId);
    try {
      if (!resource || !targetActor) throw new Error('请选择唯一的资源和目标角色。');
      const binding = planActorResource(resource, targetActor, selection.actionTarget);
      const definitions = selection.kind === 'character-pose'
        ? targetActor.mode === 'adaptive-parts' ? targetActor.bodyPoses : undefined
        : targetActor.mode !== 'composite' ? targetActor.skins : undefined;
      const reserved = [...(definitions ?? []), ...plans.filter(plan => plan.resource.kind === resource.kind &&
        plan.binding.characterId === binding.characterId)].map(item => normalizeResourceName(item.name));
      if (reserved.length >= 64) throw new Error('目标角色已达此类资源的数量上限。');
      plans.push({ resource, binding, name: allocateUniqueResourceName(resource.definition.name, new Set(reserved)).name });
    } catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
  }
  return { plans, issues };
}

export function buildProjectResourceImportPreview(
  sourceProject: Project,
  targetProject: Project,
  selections: readonly ProjectResourceImportSelection[],
  reuseIdenticalAssets = false,
  reuseDefinitions: readonly ProjectResourceReuseSelection[] = [],
  canReuseAsset: (source: Asset, target: Asset) => boolean = () => true,
  trackBorrowedActions = selections.length === 1 && selections[0]?.kind === 'character-action',
): ProjectResourceImportPreviewPlan {
  const closure = collectProjectResourceClosure(sourceProject, selections);
  const actions = planActionImports(sourceProject, targetProject, selections, trackBorrowedActions, false);
  const actorResources = planActorPoseAndSkinImports(sourceProject, targetProject, selections);
  const reuseAnalysis = analyzeProjectResourceReuse({
    sourceProject,
    targetProject,
    closure,
  });
  const templateCharacterIds = new Set(closure.templateCharacterIds);
  const effectiveReuseDefinitions = reuseDefinitions.filter(
    (choice) =>
      !(choice.kind === 'character' && templateCharacterIds.has(choice.sourceId)),
  );
  const reusePlan = resolveDefinitionReusePlan(reuseAnalysis, effectiveReuseDefinitions, closure, targetProject);
  const effectiveScope = collectEffectiveImportScope(
    sourceProject,
    selections,
    closure,
    reusePlan.reusedAnimations,
    reusePlan.reusedCharacters,
  );

  const occupiedCharacterNames = new Set(
    targetProject.characters.map((character) =>
      normalizeResourceName(character.name),
    ),
  );
  const occupiedAnimationNames = new Set(
    targetProject.animations.map((animation) =>
      normalizeResourceName(animation.name),
    ),
  );
  const nameConflicts: ProjectResourceImportPreviewPlan['nameConflicts'] = [];

  for (const character of effectiveScope.charactersToCreate) {
    const allocated = allocateUniqueResourceName(
      character.name,
      occupiedCharacterNames,
    );
    if (allocated.conflicted) {
      nameConflicts.push({
        kind: 'character',
        sourceName: character.name,
        resolvedName: allocated.name,
      });
    }
  }
  for (const animation of effectiveScope.animationsToCreate) {
    const allocated = allocateUniqueResourceName(
      animation.name,
      occupiedAnimationNames,
    );
    if (allocated.conflicted) {
      nameConflicts.push({
        kind: 'animation',
        sourceName: animation.name,
        resolvedName: allocated.name,
      });
    }
  }

  let reusableAssetCount = 0;
  for (const asset of effectiveScope.assetsToTransfer) {
    if (findProvablyReusableTargetAssets(targetProject, asset).some(target => canReuseAsset(asset, target))) {
      reusableAssetCount += 1;
    }
  }

  const newFileCount = reuseIdenticalAssets
    ? effectiveScope.assetsToTransfer.length - reusableAssetCount
    : effectiveScope.assetsToTransfer.length;

  // Distinguish user intent (reusableDefinitions) from the actual effective
  // result (effectiveReusedDefinitions after dependency-closure checks).
  const effectiveReusedDefinitions = [
    ...reusePlan.reusedAnimations.values(),
    ...reusePlan.reusedCharacters.values(),
  ].map((candidate) => ({
    kind: candidate.kind,
    sourceId: candidate.sourceId,
    sourceName: candidate.sourceName,
    targetId: candidate.targetId,
    targetName: candidate.targetName,
  }));

  // Add degradation diagnostics for rejected choices (dependency-closure or
  // identity mismatches) so the UI can explain why a candidate is not reused.
  const extraDiagnostics = [...reuseAnalysis.diagnostics];
  for (const rejected of reusePlan.rejectedChoices) {
    const candidate = reuseAnalysis.reusableCharacterBySourceId.get(
      rejected.sourceId,
    );
    if (candidate) {
      extraDiagnostics.push({
        kind: 'character',
        sourceId: rejected.sourceId,
        sourceName: candidate.sourceName,
        targetId: rejected.targetId,
        targetName: candidate.targetName,
        code: 'SOURCE_OR_DEPENDENCY_CHANGED',
        reason:
          '依赖角色被复制或目标引用不匹配，已降级为独立定义以保证引用正确。',
      });
    }
  }

  const retainedIds = retainedShotTemplateIds(selections);
  const occupiedRetainedNames = new Set((targetProject.shotTemplates ?? []).map(item => normalizeResourceName(item.name)));
  const retainedTemplates = closure.shotTemplateIds.flatMap(id => {
    if (!retainedIds.has(id)) return [];
    const template = sourceProject.shotTemplates?.find(item => item.id === id);
    if (!template) return [];
    return [{ sourceId: template.id, sourceName: template.name,
      proposedName: allocateUniqueResourceName(template.name, occupiedRetainedNames).name }];
  });
  const retainedTemplateCount = retainedTemplates.length;
  return {
    selectedCount: selections.length,
    characterCount: effectiveScope.charactersToCreate.length,
    animationCount: effectiveScope.animationsToCreate.length,
    assetCount: effectiveScope.assetsToTransfer.length,
    templateCount: closure.shotTemplateIds.length,
    ...(closure.wholeShotIds?.length ? { wholeShotCount: closure.wholeShotIds.length } : {}),
    ...(closure.animationSegmentIds?.length ? { animationSegmentCount: closure.animationSegmentIds.length } : {}),
    ...(closure.motionPresetIds?.length ? { motionPresetCount: closure.motionPresetIds.length } : {}),
    ...(closure.actionRecipeIds?.length ? { actionRecipeCount: closure.actionRecipeIds.length } : {}),
    ...(retainedTemplateCount ? { retainedTemplateCount, instantiatedShotCount: closure.shotTemplateIds.length - retainedTemplateCount, retainedTemplates } : {}),
    subtitleStyleCount: effectiveScope.subtitleStylesToCreate.length,
    reusableAssetCount,
    newFileCount,
    reusedCharacterCount: reusePlan.reusedCharacters.size,
    reusedAnimationCount: reusePlan.reusedAnimations.size,
    reusableDefinitions: reuseAnalysis.reusableDefinitions
      .filter(
        (candidate) =>
          candidate.kind === 'animation' ||
          !templateCharacterIds.has(candidate.sourceId),
      )
      .map((candidate) => ({
        kind: candidate.kind,
        sourceId: candidate.sourceId,
        sourceName: candidate.sourceName,
        targetId: candidate.targetId,
        targetName: candidate.targetName,
      })),
    effectiveReusedDefinitions,
    reuseDiagnostics: extraDiagnostics.filter(
      (diagnostic) =>
        diagnostic.kind === 'animation' ||
        !templateCharacterIds.has(diagnostic.sourceId),
    ),
    nameConflicts,
    ...(actions.plans.length ? { actionPlans: actions.plans.map(({ gaitRhythms: _rhythms, ...summary }) => {
      void _rhythms;
      return summary;
    }) } : {}),
    issues: [...closure.issues, ...actions.issues, ...actorResources.issues],
  };
}

export function collectProjectUuidValues(project: Project): Set<string> {
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (UUID_PATTERN.test(value)) ids.add(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value && typeof value === 'object') {
      Object.values(value as Record<string, unknown>).forEach(visit);
    }
  };
  visit(project);
  return ids;
}

function createUniqueUuidAllocator(
  usedIds: Set<string>,
  createId: () => string,
): () => string {
  return () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = createId();
      if (!UUID_PATTERN.test(id) || usedIds.has(id)) continue;
      usedIds.add(id);
      return id;
    }
    throw new Error('Could not allocate a unique Project resource identity.');
  };
}

function remapStructureNodes(
  nodes: readonly FlaGraphicStructureNode[],
  remapAssetOptional: (sourceId: string) => string,
): FlaGraphicStructureNode[] {
  return nodes.map((node) => {
    if (node.type === 'bitmap') {
      return {
        ...node,
        ...(node.assetId ? { assetId: remapAssetOptional(node.assetId) } : {}),
      };
    }
    if (node.type === 'opaque') {
      return {
        ...node,
        ...(node.fallbackAssetId
          ? { fallbackAssetId: remapAssetOptional(node.fallbackAssetId) }
          : {}),
      };
    }
    if (node.type === 'group') {
      return {
        ...node,
        children: remapStructureNodes(node.children, remapAssetOptional),
      };
    }
    return {
      ...node,
      ...(node.children
        ? { children: remapStructureNodes(node.children, remapAssetOptional) }
        : {}),
    };
  });
}

function remapFlaGraphicStructure(
  structure: FlaGraphicStructure,
  remapAssetOptional: (sourceId: string) => string,
): FlaGraphicStructure {
  return {
    ...structure,
    ...(structure.symbolDefinitions
      ? {
          symbolDefinitions: Object.fromEntries(
            Object.entries(structure.symbolDefinitions).map(([defId, def]) => [
              defId,
              {
                ...def,
                children: remapStructureNodes(def.children, remapAssetOptional),
              },
            ]),
          ),
        }
      : {}),
    frames: structure.frames.map((frame) => ({
      ...frame,
      layers: frame.layers.map((layer) => ({
        ...layer,
        nodes: remapStructureNodes(layer.nodes, remapAssetOptional),
      })),
    })),
  };
}

function remapCharacterActions(
  actions: readonly CharacterAction[] | undefined,
  remapAnimation: (sourceId: string) => string,
  remapPartId: (sourceId: string) => string,
  allocateId: () => string,
  preallocatedActionIdMap?: ReadonlyMap<string, string>,
  remapBoneId: (sourceId: string) => string = id => id,
  remapCalibrationPartId?: (sourceId: string) => string | undefined,
): { actions?: CharacterAction[]; actionIdMap: Map<string, string> } {
  // The preallocated map covers every imported shared action, plus every
  // importable private copy as an alias of its imported shared origin.
  const actionIdMap = new Map<string, string>(preallocatedActionIdMap ?? []);
  if (!actions) return { actionIdMap };
  const mapped: CharacterAction[] = [];
  for (const action of actions) {
    // #1469 F2: instance isolation is the default. A private modified copy is
    // never silently promoted into the target project's shared action library:
    // it is excluded here, while references to it resolve to the imported
    // shared origin through `actionIdMap` (or degrade when that origin is
    // missing). The copy's private owner Layer lives in the source project and
    // cannot be re-created by a resource import.
    if ('kind' in action && action.instanceScope) continue;
    const nextId = actionIdMap.get(action.id) ?? allocateId();
    actionIdMap.set(action.id, nextId);
    if ('kind' in action) {
      mapped.push({
        id: nextId,
        name: action.name,
        kind: 'layered',
        tracks: action.tracks.map((track) => ({
          ...track,
          partId: remapPartId(track.partId),
          keys: track.keys.map((key) => ({ ...key })),
        })),
        ...(action.boneTracks
          ? {
              boneTracks: action.boneTracks.map((track) => ({
                ...track,
                boneId: remapBoneId(track.boneId),
                keys: track.keys.map((key) => ({ ...key })),
              })),
            }
          : {}),
        ...(action.headAnchorPartId
          ? { headAnchorPartId: remapPartId(action.headAnchorPartId) }
          : {}),
        ...(action.partPivotOffsets
          ? {
              partPivotOffsets: action.partPivotOffsets.map((entry) => ({
                ...entry,
                partId: remapPartId(entry.partId),
                offset: { ...entry.offset },
              })),
            }
          : {}),
      });
      continue;
    }
    const { borrowedAction: _borrowedAction, nativeFaceFrameOffsets, ...definition } = action;
    // Only a complete actor import has a verified face binding map. Borrowing
    // an artwork action alone must remain legal and must not change another actor's face.
    const mappedCalibration = nativeFaceFrameOffsets?.flatMap(row => {
      const targetPartId = remapCalibrationPartId?.(row.targetPartId);
      return targetPartId ? [{ ...row, targetPartId, targetPath: [...row.targetPath] }] : [];
    });
    void _borrowedAction;
    mapped.push({
      ...definition,
      id: nextId,
      animationId: remapAnimation(action.animationId),
      placement: { ...action.placement },
      ...(mappedCalibration?.length ? { nativeFaceFrameOffsets: mappedCalibration } : {}),
    });
  }
  return {
    ...(mapped.length > 0 ? { actions: mapped } : {}),
    actionIdMap,
  };
}

function remapMouthPoseSet(
  mouthPoseSet: MouthPoseSet | undefined,
  remapAsset: (sourceId: string) => string,
  remapAnimation: (sourceId: string) => string,
  remapPartId: (sourceId: string) => string,
  allocateId: () => string,
): { mouthPoseSet: MouthPoseSet | undefined; poseIdMap: Map<string, string> } {
  if (!mouthPoseSet) return { mouthPoseSet: undefined, poseIdMap: new Map() };
  const poseIdMap = new Map<string, string>();
  const poses: MouthPose[] = mouthPoseSet.poses.map((pose) => {
    const nextId = allocateId();
    poseIdMap.set(pose.id, nextId);
    return {
      ...pose,
      id: nextId,
      source:
        pose.source.kind === 'image'
          ? { ...pose.source, assetId: remapAsset(pose.source.assetId) }
          : { ...pose.source, animationId: remapAnimation(pose.source.animationId) },
      target:
        pose.target.kind === 'mouth'
          ? { kind: 'mouth', partId: remapPartId(pose.target.partId) }
          : { kind: 'face' },
    };
  });
  const remapPoseId = (id: string): string => {
    const mapped = poseIdMap.get(id);
    if (!mapped) throw new Error(`Missing remapped mouth pose ID for ${id}`);
    return mapped;
  };
  return {
    mouthPoseSet: {
      ...mouthPoseSet,
      poses,
      restPoseId: remapPoseId(mouthPoseSet.restPoseId),
      analyzerMapping: {
        rest: remapPoseId(mouthPoseSet.analyzerMapping.rest),
        open: remapPoseId(mouthPoseSet.analyzerMapping.open),
        wide: remapPoseId(mouthPoseSet.analyzerMapping.wide),
        round: remapPoseId(mouthPoseSet.analyzerMapping.round),
        closed: remapPoseId(mouthPoseSet.analyzerMapping.closed),
      },
    },
    poseIdMap,
  };
}

function remapExpressions(
  expressions: readonly CharacterExpression[] | undefined,
  remapAsset: (sourceId: string) => string,
  remapAnimation: (sourceId: string) => string,
  allocateId: () => string,
): { expressions?: CharacterExpression[]; expressionIdMap: Map<string, string> } {
  const expressionIdMap = new Map<string, string>();
  if (!expressions) return { expressionIdMap };
  const mapped: CharacterExpression[] = expressions.map((expression) => {
    const nextId = allocateId();
    expressionIdMap.set(expression.id, nextId);
    return {
      ...expression,
      id: nextId,
      ...(expression.assetId
        ? { assetId: remapAsset(expression.assetId) }
        : {}),
      ...(expression.visualSource
        ? {
            visualSource: {
              ...expression.visualSource,
              animationId: remapAnimation(expression.visualSource.animationId),
            },
          }
        : {}),
    };
  });
  return { expressions: mapped, expressionIdMap };
}

function remapExpressionTalkingSources(
  sources: Character['expressionTalkingSources'],
  expressionIdMap: ReadonlyMap<string, string>,
  remapAnimation: (sourceId: string) => string,
): Character['expressionTalkingSources'] {
  if (!sources) return undefined;
  return Object.fromEntries(
    Object.entries(sources).map(([sourceExprId, entry]) => {
      const targetExprId = expressionIdMap.get(sourceExprId);
      if (!targetExprId) {
        throw new Error(`Missing remapped expression ID for ${sourceExprId}`);
      }
      return [
        targetExprId,
        {
          ...entry,
          animationId: remapAnimation(entry.animationId),
          playback: { ...entry.playback },
        },
      ];
    }),
  );
}

/**
 * Two-phase project-level ID remapper & candidate Project builder:
 * Phase 1: Allocate all target project-level IDs (assets, animations, characters, voice profiles) and conflict-safe names.
 * Phase 2: Rewrite all formal references while preserving definition-local / source identities.
 * Validates the resulting candidate Project with `ProjectSchema.parse`.
 */
export function buildImportedProjectCandidate(options: {
  targetProject: Project;
  sourceProject: Project;
  closure: ProjectResourceImportClosure;
  plannedAssets: readonly PlannedAssetTransfer[];
  createId: () => string;
  updatedAtIso: string;
  reusedAnimations?: ReadonlyMap<string, ProjectResourceReusableDefinition>;
  reusedCharacters?: ReadonlyMap<string, ProjectResourceReusableDefinition>;
  /** Optional explicit selection list used to avoid creating orphan animations only owned by reused characters. */
  selections?: readonly ProjectResourceImportSelection[];
  trackBorrowedActions?: boolean;
}): BuiltProjectResourceImportCandidate {
  const {
    targetProject,
    sourceProject,
    closure,
    plannedAssets,
    createId,
    updatedAtIso,
    reusedAnimations = new Map(),
    reusedCharacters = new Map(),
    selections,
    trackBorrowedActions = selections?.length === 1 && selections[0]?.kind === 'character-action',
  } = options;

  // Template clips/attachments reference their character's internal part,
  // expression, and action identities, so only those characters are copied;
  // unrelated character reuse choices in the same batch stay valid.
  const templateCharacterIds = new Set(closure.templateCharacterIds);
  const effectiveReusedCharacters = new Map<string, ProjectResourceReusableDefinition>(
    [...reusedCharacters].filter(
      ([sourceId]) => !templateCharacterIds.has(sourceId),
    ),
  );

  const effectiveScope = selections
    ? collectEffectiveImportScope(
        sourceProject,
        selections,
        closure,
        reusedAnimations,
        effectiveReusedCharacters,
      )
    : {
        charactersToCreate: closure.characters.filter(
          (character) => !effectiveReusedCharacters.has(character.id),
        ),
        animationsToCreate: closure.animations.filter(
          (animation) => !reusedAnimations.has(animation.id),
        ),
        assetsToTransfer: closure.assets,
        voiceProfilesToCreate: closure.voiceProfiles.filter(
          (profile) => !effectiveReusedCharacters.has(profile.characterId),
        ),
        subtitleStylesToCreate: [],
      };
  const animationsToCreateIds = new Set(
    effectiveScope.animationsToCreate.map((animation) => animation.id),
  );
  const charactersToCreateIds = new Set(
    effectiveScope.charactersToCreate.map((character) => character.id),
  );

  const usedIds = new Set([
    ...collectProjectUuidValues(targetProject),
    ...collectProjectUuidValues(sourceProject),
    ...plannedAssets.map((item) => item.targetId),
  ]);
  const allocateId = createUniqueUuidAllocator(usedIds, createId);

  // Phase 1: Allocate project-level IDs & conflict-safe names, or bind
  // verified reused target definitions (including internal part & action IDs).
  const assetIdMap = new Map<string, string>();
  const reusedAssetIds: string[] = [];
  for (const planned of plannedAssets) {
    assetIdMap.set(planned.sourceAsset.id, planned.targetId);
    if (planned.reused) {
      reusedAssetIds.push(planned.targetId);
    }
  }

  const animationIdMap = new Map<string, string>();
  const animationNameMap = new Map<string, string>();
  const reusedAnimationIds: string[] = [];
  const occupiedAnimationNames = new Set(
    targetProject.animations.map((animation) =>
      normalizeResourceName(animation.name),
    ),
  );
  const nameConflicts: BuiltProjectResourceImportCandidate['nameConflicts'] = [];
  for (const animation of closure.animations) {
    const reused = reusedAnimations.get(animation.id);
    if (reused) {
      animationIdMap.set(animation.id, reused.targetId);
      reusedAnimationIds.push(reused.targetId);
      continue;
    }
    if (!animationsToCreateIds.has(animation.id)) {
      continue;
    }
    animationIdMap.set(animation.id, allocateId());
    const allocated = allocateUniqueResourceName(
      animation.name,
      occupiedAnimationNames,
    );
    animationNameMap.set(animation.id, allocated.name);
    if (allocated.conflicted) {
      nameConflicts.push({
        kind: 'animation',
        sourceName: animation.name,
        resolvedName: allocated.name,
      });
    }
  }

  const characterIdMap = new Map<string, string>();
  const characterNameMap = new Map<string, string>();
  const characterPartIdMaps = new Map<string, Map<string, string>>();
  const characterActionIdMaps = new Map<string, Map<string, string>>();
  /**
   * Source action ids that are shared (not instance-private) per Character. A
   * `motionMapping` that already referenced a shared origin must win the #1470
   * dedupe over one that only referenced a private copy.
   */
  const characterSharedActionIds = new Map<string, Set<string>>();
  const voiceProfileIdMap = new Map<string, string>();
  const reusedCharacterIds: string[] = [];
  const occupiedCharacterNames = new Set(
    targetProject.characters.map((character) =>
      normalizeResourceName(character.name),
    ),
  );
  for (const character of closure.characters) {
    const reused = effectiveReusedCharacters.get(character.id);
    if (reused) {
      characterIdMap.set(character.id, reused.targetId);
      reusedCharacterIds.push(reused.targetId);
      for (const [sourceId, targetId] of Object.entries(reused.voiceProfileIdMap ?? {})) {
        voiceProfileIdMap.set(sourceId, targetId);
      }
      if (reused.partIdMap) {
        characterPartIdMaps.set(
          character.id,
          new Map(Object.entries(reused.partIdMap)),
        );
      }
      const sharedIds = new Set(Object.keys(reused.actionIdMap ?? {}));
      const actionsById = new Map(character.actions?.map((action) => [action.id, action]));
      const referenceIds = new Map<string, string>(reused.actionIdMap ? Object.entries(reused.actionIdMap) : []);
      for (const action of actionsById.values()) {
        const shared = resolveSharedActionForImport(action, actionsById);
        const targetId = shared && referenceIds.get(shared.id);
        if (targetId) referenceIds.set(action.id, targetId);
      }
      characterActionIdMaps.set(character.id, referenceIds);
      characterSharedActionIds.set(character.id, sharedIds);
      continue;
    }
    if (!charactersToCreateIds.has(character.id)) {
      continue;
    }
    characterIdMap.set(character.id, allocateId());
    const allocated = allocateUniqueResourceName(
      character.name,
      occupiedCharacterNames,
    );
    characterNameMap.set(character.id, allocated.name);
    if (allocated.conflicted) {
      nameConflicts.push({
        kind: 'character',
        sourceName: character.name,
        resolvedName: allocated.name,
      });
    }
    // Pre-allocate part and action IDs for every imported character in Phase 1
    // so cross-character `motionMappings` can remap sourceCharacterId,
    // sourceActionId, rules.sourcePartId, generatedActionId, and targetPartId
    // deterministically regardless of character order in the batch.
    if (character.mode === 'adaptive-parts') {
      const partIdMap = new Map<string, string>();
      for (const part of character.parts) {
        partIdMap.set(part.partId, allocateId());
      }
      characterPartIdMaps.set(character.id, partIdMap);
    }
    if (character.actions && character.actions.length > 0) {
      const actionsById = new Map(
        character.actions.map((action) => [action.id, action]),
      );
      const actionIdMap = new Map<string, string>();
      const sharedActionIds = new Set<string>();
      // #1469 F2: allocate one target id per imported shared action and alias
      // every importable private copy to it, so `motionMappings` and any other
      // formal reference remap deterministically regardless of authored order.
      for (const action of character.actions) {
        const sharedAction = resolveSharedActionForImport(action, actionsById);
        if (!sharedAction) continue;
        const targetId = actionIdMap.get(sharedAction.id) ?? allocateId();
        actionIdMap.set(sharedAction.id, targetId);
        actionIdMap.set(action.id, targetId);
        // #1470: remember which source ids are real shared actions so a
        // collapsed alias group can prefer the mapping that was authored
        // against the shared origin.
        if (sharedAction.id === action.id) sharedActionIds.add(action.id);
      }
      characterActionIdMaps.set(character.id, actionIdMap);
      if (sharedActionIds.size > 0) {
        characterSharedActionIds.set(character.id, sharedActionIds);
      }
    }
  }
  for (const voiceProfile of effectiveScope.voiceProfilesToCreate) {
    if (!voiceProfileIdMap.has(voiceProfile.id)) {
      voiceProfileIdMap.set(voiceProfile.id, allocateId());
    }
  }

  const subtitleStyleIdMap = new Map<string, string>();
  const subtitleStyleNameMap = new Map<string, string>();
  const occupiedSubtitleStyleNames = new Set(
    targetProject.subtitleStyles.map((style) =>
      normalizeResourceName(style.name),
    ),
  );
  for (const style of effectiveScope.subtitleStylesToCreate) {
    subtitleStyleIdMap.set(style.id, allocateId());
    const allocated = allocateUniqueResourceName(
      style.name,
      occupiedSubtitleStyleNames,
    );
    subtitleStyleNameMap.set(style.id, allocated.name);
  }
  const characterExpressionIdMaps = new Map<string, Map<string, string>>();
  const characterMouthPoseIdMaps = new Map<string, Map<string, string>>();

  const remapAsset = (sourceId: string): string => {
    const targetId = assetIdMap.get(sourceId);
    if (!targetId) {
      throw new Error(`Missing remapped asset ID for ${sourceId}.`);
    }
    return targetId;
  };
  const remapAssetOptional = (sourceId: string): string =>
    assetIdMap.get(sourceId) ?? sourceId;
  const remapAnimation = (sourceId: string): string => {
    const targetId = animationIdMap.get(sourceId);
    if (!targetId) {
      throw new Error(`Missing remapped animation ID for ${sourceId}.`);
    }
    return targetId;
  };
  // #1449: an instance-scoped action copy is private to the Character Layer
  // instance that owns it in the source project. Cross-project import never
  // brings that Shot/Layer, so no target-project Layer id can re-establish the
  // private owner (#1469 F2).

  // Phase 2: Rewrite all formal references.
  const importedAssets: Asset[] = [];
  for (const planned of plannedAssets) {
    if (planned.reused) continue;
    const sourceAsset = planned.sourceAsset;
    if (sourceAsset.kind === 'image') {
      importedAssets.push({
        ...sourceAsset,
        id: planned.targetId,
        relativePath: planned.targetRelativePath,
        ...(planned.sha256 ? { sha256: planned.sha256 } : {}),
        ...(planned.sha256 ? { importedImageOrigin: imageSourceIdentity(sourceProject.id, sourceAsset, planned.sha256) } : {}),
        ...(sourceAsset.derivedSource?.sourceAssetId ? { derivedSource: {
          ...sourceAsset.derivedSource, sourceAssetId: assetIdMap.get(sourceAsset.derivedSource.sourceAssetId),
        } } : {}),
        ...(sourceAsset.flaGraphicFrame
          ? {
              flaGraphicFrame: {
                ...sourceAsset.flaGraphicFrame,
                definitionId: remapAnimation(
                  sourceAsset.flaGraphicFrame.definitionId,
                ),
              },
            }
          : {}),
      });
    } else {
      importedAssets.push({
        ...sourceAsset,
        id: planned.targetId,
        relativePath: planned.targetRelativePath,
        ...(planned.sha256 ? { sha256: planned.sha256 } : {}),
      });
    }
  }

  const importedAnimations: ProjectAnimationDefinition[] =
    effectiveScope.animationsToCreate.map((animation) => {
      const targetId = remapAnimation(animation.id);
      const targetName = animationNameMap.get(animation.id)!;
      const importProvenance = {
        sourceProjectId: sourceProject.id,
        sourceDefinitionId: animation.id,
        importedName: targetName,
      };
      if (isFlaGraphicDefinition(animation)) {
        const frames: FlaGraphicDefinition['frames'] = animation.frames.map((frame) => ({
          ...frame,
          ...(frame.assetId ? { assetId: remapAssetOptional(frame.assetId) } : {}),
        }));
        return {
          ...animation,
          id: targetId,
          name: targetName,
          frames,
          ...(animation.structure
            ? {
                structure: remapFlaGraphicStructure(
                  animation.structure,
                  remapAssetOptional,
                ),
              }
            : {}),
          importProvenance,
        };
      }
      const plainFrames: AnimationDefinition['frames'] = animation.frames.map((frame) => ({
        ...frame,
        assetId: remapAssetOptional(frame.assetId),
      }));
      return {
        ...animation,
        id: targetId,
        name: targetName,
        frames: plainFrames,
        importProvenance,
      };
    });

  const borrowedOnlyPartIdMaps = new Map<string, Map<string, string>>();
  // R010: Pre-allocate IDs & unique names for imported project-level UniversalMotionAssets
  // so Character `universalMotionMappings` can remap cleanly onto them!
  const importedUniversalMotions: NonNullable<Project['universalMotions']> = [];
  const universalMotionIdMap = new Map<string, string>();
  const occupiedUniversalMotionNames = new Set(
    (targetProject.universalMotions ?? []).map((item) => normalizeResourceName(item.name)),
  );
  for (const motionId of closure.universalMotionIds ?? []) {
    const sourceMotion = sourceProject.universalMotions?.find((item) => item.id === motionId);
    if (!sourceMotion) continue;
    const nextId = allocateId();
    universalMotionIdMap.set(sourceMotion.id, nextId);
    const allocatedName = allocateUniqueResourceName(sourceMotion.name, occupiedUniversalMotionNames).name;
    const mappedSourceCharId = sourceMotion.sourceCharacterId
      ? characterIdMap.get(sourceMotion.sourceCharacterId)
      : undefined;
    importedUniversalMotions.push({
      ...structuredClone(sourceMotion),
      id: nextId,
      name: allocatedName,
      ...(mappedSourceCharId ? { sourceCharacterId: mappedSourceCharId } : { sourceCharacterId: undefined }),
    });
  }
  const allShotSources = shotSources(sourceProject, closure.shotTemplateIds, closure.wholeShotIds, closure.compositionIds)
    .flatMap(template => [template, ...(template.authored ? alternateShotTakes(sourceProject, template.authored) : [])
      .map(take => ({ id: take.id, name: take.name, snapshot: take.shot }))]);
  const retainedOwners = new Set(allShotSources.flatMap(template => [...retainedTemplateDefinitionOwners(template.snapshot)]));
  const remapRetainedSkins = (character: Exclude<Character, { mode: 'composite' }>,
    partId: (id: string) => string, expressionId: (id: string) => string, poseId: (id: string) => string) =>
    character.skins?.map(skin => ({
      ...skin,
      ...(skin.whole ? { whole: { ...skin.whole, assetId: remapAsset(skin.whole.assetId) } } : {}),
      ...(skin.partImages ? { partImages: Object.fromEntries(Object.entries(skin.partImages).map(([id, image]) =>
        [partId(id), { ...image, assetId: remapAsset(image.assetId) }])) } : {}),
      ...(skin.expressionImages ? { expressionImages: Object.fromEntries(Object.entries(skin.expressionImages)
        .map(([id, asset]) => [expressionId(id), remapAsset(asset)])) } : {}),
      ...(skin.poseImages ? { poseImages: Object.fromEntries(Object.entries(skin.poseImages)
        .map(([id, asset]) => [poseId(id), remapAsset(asset)])) } : {}),
      ...(skin.mouthOpenAssetId ? { mouthOpenAssetId: remapAsset(skin.mouthOpenAssetId) } : {}),
    }));
  const importedCharacters: Character[] =
    effectiveScope.charactersToCreate.map((character) => {
    const targetCharacterId = characterIdMap.get(character.id)!;
    const targetVoiceProfileId = voiceProfileIdMap.get(
      character.defaultVoiceProfileId,
    )!;
    const targetName = characterNameMap.get(character.id)!;

    if (character.mode === 'adaptive-parts') {
      const partIdMap =
        characterPartIdMaps.get(character.id) ?? new Map<string, string>();
      const parts = character.parts.map((part) => {
        const nextPartId = partIdMap.get(part.partId) ?? allocateId();
        partIdMap.set(part.partId, nextPartId);
        const visualSource = part.visualSource
          ? part.visualSource.kind === 'image'
            ? {
                ...part.visualSource,
                assetId: remapAsset(part.visualSource.assetId),
              }
            : {
                ...part.visualSource,
                animationId: remapAnimation(part.visualSource.animationId),
              }
          : undefined;
        const remappedBaseline = part.autoRigBaseline
          ? (() => {
              const { originalAssetId, sourceAssetId, ...restBaseline } = part.autoRigBaseline;
              const nextOriginalAssetId = originalAssetId ? assetIdMap.get(originalAssetId) : undefined;
              const nextSourceAssetId = sourceAssetId ? assetIdMap.get(sourceAssetId) : undefined;
              return {
                ...restBaseline,
                ...(nextOriginalAssetId ? { originalAssetId: nextOriginalAssetId } : {}),
                ...(nextSourceAssetId ? { sourceAssetId: nextSourceAssetId } : {}),
              };
            })()
          : undefined;
        return {
          ...part,
          partId: nextPartId,
          ...(part.assetId ? { assetId: remapAsset(part.assetId) } : {}),
          ...(visualSource ? { visualSource } : {}),
          ...(remappedBaseline ? { autoRigBaseline: remappedBaseline } : {}),
        };
      });
      const remapPartId = (sourcePartId: string): string => {
        const mapped = partIdMap.get(sourcePartId);
        if (!mapped) {
          throw new Error(`Missing remapped part ID for ${sourcePartId}.`);
        }
        return mapped;
      };

      const { expressions, expressionIdMap } = remapExpressions(
        character.expressions,
        remapAsset,
        remapAnimation,
        allocateId,
      );
      const defaultExpressionId = character.defaultExpressionId
        ? expressionIdMap.get(character.defaultExpressionId)
        : undefined;
      characterExpressionIdMaps.set(character.id, expressionIdMap);
      const expressionTalkingSources = remapExpressionTalkingSources(
        character.expressionTalkingSources,
        expressionIdMap,
        remapAnimation,
      );
      const { mouthPoseSet, poseIdMap: mouthPoseIdMap } = remapMouthPoseSet(
        character.mouthPoseSet,
        remapAsset,
        remapAnimation,
        remapPartId,
        allocateId,
      );
      characterMouthPoseIdMaps.set(character.id, mouthPoseIdMap);
      const { actions, actionIdMap } = remapCharacterActions(
        character.actions,
        remapAnimation,
        remapPartId,
        allocateId,
        characterActionIdMaps.get(character.id),
        undefined,
        id => partIdMap.get(id),
      );
      const bodyPoses: CharacterBodyPose[] | undefined = character.bodyPoses?.map(
        (pose) => ({
          ...pose,
          id: allocateId(),
          parts: pose.parts.map((entry) => ({
            ...entry,
            partId: remapPartId(entry.partId),
            properties: { ...entry.properties },
            ...(entry.referencePivot
              ? { referencePivot: { ...entry.referencePivot } }
              : {}),
          })),
          // Bone IDs are scoped to the source Character and remain stable in
          // the imported Character, just like skin and template Bone targets.
          ...(pose.bones ? { bones: structuredClone(pose.bones) } : {}),
        }),
      );
      const armChain = character.armChain
        ? {
            ...character.armChain,
            segments: character.armChain.segments.map((segment) => ({
              ...segment,
              partId: remapPartId(segment.partId),
              joint: { ...segment.joint },
            })),
            tip: { ...character.armChain.tip },
          }
        : undefined;
      const armChains = character.armChains?.map((entry) => ({
        ...entry,
        chain: {
          ...entry.chain,
          segments: entry.chain.segments.map((segment) => ({
            ...segment,
            partId: remapPartId(segment.partId),
            joint: { ...segment.joint },
          })),
          tip: { ...entry.chain.tip },
        },
      }));
      // #1455: a Bone `partId` references the Character's own Part identity,
      // so it must reuse the same Part remap as the Parts/arm chains.
      // `parentBoneId` is Character-local and stays intact, keeping the tree
      // shape unchanged.
      const bones = character.bones?.map((bone) => ({
        ...bone,
        ...(bone.partId ? { partId: remapPartId(bone.partId) } : {}),
      }));
      // #1459: a vector skin's Bone ids are Character-local like `parentBoneId`,
      // while its Part identity must reuse the same Part remap as the Parts.
      const vectorSkins = character.vectorSkins?.map((skin) => ({
        ...skin,
        partId: remapPartId(skin.partId),
      }));
      // #1712 V3: a bitmap skin's Bone ids are Character-local like `parentBoneId`,
      // while its Part identity must reuse the same Part remap as the Parts.
      const bitmapSkins = character.bitmapSkins?.map((skin) => ({
        ...skin,
        id: allocateId(),
        partId: remapPartId(skin.partId),
        vertices: skin.vertices.map((vertex) => ({ ...vertex })),
        triangles: [...skin.triangles],
        bindBones: skin.bindBones.map((entry) => ({
          ...entry,
          restWorld: { ...entry.restWorld },
        })),
        weights: skin.weights.map((entry) => ({
          ...entry,
          influences: entry.influences.map((inf) => ({ ...inf })),
        })),
        ...(skin.manualVertexIndices ? { manualVertexIndices: [...skin.manualVertexIndices] } : {}),
        ...(skin.seamOverlap !== undefined ? { seamOverlap: skin.seamOverlap } : {}),
      }));
      const bindPose = character.bindPose
        ? Object.fromEntries(
            Object.entries(character.bindPose).map(([boneId, pose]) => [boneId, { ...pose }]),
          )
        : undefined;
      // Preserve motionMappings only when the referenced source character, its
      // source action, every rule's sourcePartId, the generatedActionId, and
      // every defined targetPartId are all completely remapped in this batch.
      // When the source character is not imported, drop the dangling mapping
      // while keeping the target character's independent generatedAction usable.
      const mappingCandidates: ImportedMotionMappingCandidate[] =
        character.motionMappings?.flatMap((mapping): ImportedMotionMappingCandidate[] => {
          const mappedSourceCharacterId = characterIdMap.get(
            mapping.sourceCharacterId,
          );
          if (
            !mappedSourceCharacterId ||
            mappedSourceCharacterId === targetCharacterId
          ) {
            return [];
          }
          const mappedSourceActionId = characterActionIdMaps
            .get(mapping.sourceCharacterId)
            ?.get(mapping.sourceActionId);
          const sourcePartIdMap = characterPartIdMaps.get(
            mapping.sourceCharacterId,
          );
          const mappedGeneratedActionId = actionIdMap.get(
            mapping.generatedActionId,
          );
          if (
            !mappedSourceActionId ||
            !sourcePartIdMap ||
            !mappedGeneratedActionId
          ) {
            return [];
          }
          const remappedRules: CharacterMotionMapping['rules'] = [];
          for (const rule of mapping.rules) {
            const mappedSourcePartId = sourcePartIdMap.get(rule.sourcePartId);
            if (!mappedSourcePartId) {
              return [];
            }
            const mappedTargetPartId = rule.targetPartId
              ? partIdMap.get(rule.targetPartId)
              : undefined;
            if (rule.targetPartId && !mappedTargetPartId) {
              return [];
            }
            remappedRules.push({
              ...rule,
              sourcePartId: mappedSourcePartId,
              ...(mappedTargetPartId
                ? { targetPartId: mappedTargetPartId }
                : { targetPartId: undefined }),
              pivotOffset: { ...rule.pivotOffset },
              properties: [...rule.properties],
            });
          }
          return [
            {
              mapping: {
                ...mapping,
                sourceCharacterId: mappedSourceCharacterId,
                sourceActionId: mappedSourceActionId,
                generatedActionId: mappedGeneratedActionId,
                rules: remappedRules,
              },
              preferShared:
                characterSharedActionIds
                  .get(mapping.sourceCharacterId)
                  ?.has(mapping.sourceActionId) ?? false,
              sourceActionId: mapping.sourceActionId,
              generatedActionId: mapping.generatedActionId,
            },
          ];
        }) ?? [];
      const motionMappings = dedupeImportedMotionMappings(mappingCandidates);
      const borrowedIds = new Map<string, string>();
      const borrowedPartId = (id: string) => {
        const known = partIdMap.get(id) ?? borrowedIds.get(id);
        if (known) return known;
        const fresh = allocateId();
        borrowedIds.set(id, fresh);
        return fresh;
      };
      const rawBorrowed = character.borrowedRig && remapBorrowedRigAssets(character.borrowedRig, remapAsset);
      const borrowedRig = rawBorrowed && { ...rawBorrowed,
        parts: rawBorrowed.parts.map(part => ({ ...part, partId: borrowedPartId(part.partId) })),
        bones: rawBorrowed.bones?.map(bone => ({ ...bone, ...(bone.partId ? { partId: borrowedPartId(bone.partId) } : {}) })),
      };
      if (borrowedIds.size) borrowedOnlyPartIdMaps.set(character.id, borrowedIds);

      // R010: Preserve & remap Character universalMotionMappings (both builtin:* and imported
      // project-level UniversalMotionAssets, plus remapped generatedActionId and local bone rules).
      const remapUniversalMapping = (mapping: NonNullable<typeof character.universalMotionMappings>[number]) => {
        const isBuiltin = BUILTIN_UNIVERSAL_MOTIONS.some(
          (b) => b.id === mapping.universalMotionId || b.builtInKey === mapping.universalMotionId,
        );
        const mappedMotionId = isBuiltin
          ? mapping.universalMotionId
          : universalMotionIdMap.get(mapping.universalMotionId) ??
            (targetProject.universalMotions?.some((m) => m.id === mapping.universalMotionId)
              ? mapping.universalMotionId
              : undefined);
        if (!mappedMotionId) return [];
        const mappedGenActionId = mapping.generatedActionId
          ? actionIdMap.get(mapping.generatedActionId)
          : undefined;
        if (!mappedGenActionId) return [];
        return [{
          ...mapping,
          universalMotionId: mappedMotionId,
          generatedActionId: mappedGenActionId,
          rules: mapping.rules.map((rule) => ({ ...rule })),
        }];
      };
      const universalMotionMappings = character.universalMotionMappings?.flatMap(remapUniversalMapping);
      const universalMotionActionSources = character.universalMotionActionSources?.flatMap(remapUniversalMapping);

      return {
        ...character,
        id: targetCharacterId,
        name: targetName,
        defaultVoiceProfileId: targetVoiceProfileId,
        parts,
        ...(character.semanticSlotRoles ? { semanticSlotRoles: Object.fromEntries(Object.entries(character.semanticSlotRoles)
          .map(([id, role]) => [remapPartId(id), role])) } : {}),
        ...(character.faceBinding
          ? {
              faceBinding: {
                ...character.faceBinding,
                ...(character.faceBinding.expressionPlacements ? {
                  expressionPlacements: Object.fromEntries(
                    Object.entries(character.faceBinding.expressionPlacements).flatMap(([id, placement]) => {
                      const mapped = expressionIdMap.get(id);
                      return mapped ? [[mapped, placement]] : [];
                    }),
                  ),
                } : {}),
                targetPartId: remapPartId(character.faceBinding.targetPartId),
                replacePartIds:
                  character.faceBinding.replacePartIds.map(remapPartId),
              },
            }
          : {}),
        ...(expressions ? { expressions } : {}),
        ...(defaultExpressionId ? { defaultExpressionId } : {}),
        ...(borrowedRig ? { borrowedRig } : {}),
        ...(character.riglessAppearance ? { riglessAppearance: { ...character.riglessAppearance,
          assetId: remapAsset(character.riglessAppearance.assetId) } } : {}),
        ...(character.mouthOpenAssetId
          ? { mouthOpenAssetId: remapAsset(character.mouthOpenAssetId) }
          : {}),
        ...(character.mouthOpenVisualSource
          ? {
              mouthOpenVisualSource: {
                ...character.mouthOpenVisualSource,
                animationId: remapAnimation(
                  character.mouthOpenVisualSource.animationId,
                ),
              },
            }
          : {}),
        ...(character.headMotionBinding
          ? {
              headMotionBinding: {
                partIds: character.headMotionBinding.partIds.map(remapPartId),
              },
            }
          : {}),
        ...(character.talkingAnimationId
          ? { talkingAnimationId: remapAnimation(character.talkingAnimationId) }
          : {}),
        ...(mouthPoseSet ? { mouthPoseSet } : {}),
        ...(expressionTalkingSources ? { expressionTalkingSources } : {}),
        // #1469 F2: clearing this explicitly prevents the source Character's
        // promoted private actions from leaking through `...character`.
        ...(actions ? { actions } : { actions: undefined }),
        ...(bodyPoses ? { bodyPoses } : {}),
        ...(armChain ? { armChain } : {}),
        ...(armChains ? { armChains } : {}),
        ...(bones ? { bones } : {}),
        ...(bindPose ? { bindPose } : {}),
        ...(vectorSkins ? { vectorSkins } : {}),
        ...(bitmapSkins ? { bitmapSkins } : {}),
        universalMotionActionSources,
        ...(universalMotionMappings && universalMotionMappings.length > 0
          ? { universalMotionMappings }
          : { universalMotionMappings: undefined }),
        ...(character.skins ? { skins: remapRetainedSkins(character, remapPartId,
          id => characterExpressionIdMaps.get(character.id)?.get(id) ?? id,
          id => characterMouthPoseIdMaps.get(character.id)?.get(id) ?? id) } : {}),
        ...(retainedOwners.has(character.id) ? {
          ...(character.controllers ? { controllers: character.controllers.map(controller => ({
            ...controller, samples: controller.samples.map(sample => ({
              ...sample,
              ...(sample.parts ? { parts: Object.fromEntries(Object.entries(sample.parts)
                .map(([id, pose]) => [remapPartId(id), pose])) } : {}),
              ...(sample.expressionId ? { expressionId: characterExpressionIdMaps.get(character.id)?.get(sample.expressionId) ??
                sample.expressionId } : {}),
            })),
          })) } : {}),
        } : {}),

        ...(motionMappings && motionMappings.length > 0
          ? { motionMappings }
          : { motionMappings: undefined }),
        importProvenance: {
          sourceProjectId: sourceProject.id,
          sourceDefinitionId: character.id,
          importedName: targetName,
          ...(partIdMap.size > 0
            ? { partIdMap: Object.fromEntries(partIdMap.entries()) }
            : {}),
          ...(actionIdMap.size > 0
            ? { actionIdMap: Object.fromEntries([...actionIdMap].filter(([id]) =>
                characterSharedActionIds.get(character.id)?.has(id))) }
            : {}),
        },
      };
    }

    const unusedPartRemapper = (id: string): string => id;
    const { expressions, expressionIdMap } = remapExpressions(
      character.expressions,
      remapAsset,
      remapAnimation,
      allocateId,
    );
    const defaultExpressionId = expressionIdMap.get(character.defaultExpressionId);
    if (!defaultExpressionId || !expressions) {
      throw new Error('The source Character has no default expression.');
    }
    characterExpressionIdMaps.set(character.id, expressionIdMap);
    const expressionTalkingSources = remapExpressionTalkingSources(
      character.expressionTalkingSources,
      expressionIdMap,
      remapAnimation,
    );
    const { mouthPoseSet, poseIdMap: mouthPoseIdMap } = remapMouthPoseSet(
      character.mouthPoseSet,
      remapAsset,
      remapAnimation,
      unusedPartRemapper,
      allocateId,
    );
    characterMouthPoseIdMaps.set(character.id, mouthPoseIdMap);
    const { actions, actionIdMap: nonAdaptiveActionIdMap } =
      remapCharacterActions(
        character.actions,
        remapAnimation,
        unusedPartRemapper,
        allocateId,
        characterActionIdMaps.get(character.id),
      );

    const common = {
      id: targetCharacterId,
      name: targetName,
      defaultVoiceProfileId: targetVoiceProfileId,
      ...(character.baseAssetId
        ? { baseAssetId: remapAsset(character.baseAssetId) }
        : {}),
      expressions,
      defaultExpressionId,
      ...(character.mouthOpenAssetId
        ? { mouthOpenAssetId: remapAsset(character.mouthOpenAssetId) }
        : {}),
      ...(character.mouthOpenVisualSource
        ? {
            mouthOpenVisualSource: {
              ...character.mouthOpenVisualSource,
              animationId: remapAnimation(
                character.mouthOpenVisualSource.animationId,
              ),
            },
          }
        : {}),
      ...(character.talkingAnimationId
        ? { talkingAnimationId: remapAnimation(character.talkingAnimationId) }
        : {}),
      ...(mouthPoseSet ? { mouthPoseSet } : {}),
      ...(expressionTalkingSources ? { expressionTalkingSources } : {}),
      // #1469 F2: clearing this explicitly prevents the source Character's
      // promoted private actions from leaking through `...character`.
      ...(actions ? { actions } : { actions: undefined }),
      importProvenance: {
        sourceProjectId: sourceProject.id,
        sourceDefinitionId: character.id,
        importedName: targetName,
        ...(nonAdaptiveActionIdMap.size > 0
          ? {
              actionIdMap: Object.fromEntries([...nonAdaptiveActionIdMap].filter(([id]) =>
                characterSharedActionIds.get(character.id)?.has(id))),
            }
          : {}),
      },
    };

    if (character.mode === 'composite') {
      return {
        ...character,
        ...common,
        bodyAssetId: remapAsset(character.bodyAssetId),
        ...(character.head
          ? {
              head: {
                ...character.head,
                assetId: remapAsset(character.head.assetId),
              },
            }
          : {}),
      };
    }

    return {
      ...character,
      ...common,
      ...(character.skins ? {
        skins: remapRetainedSkins(character, unusedPartRemapper, id => expressionIdMap.get(id) ?? id,
          id => mouthPoseIdMap.get(id) ?? id),
      } : {}),
    };
  });

  const importedVoiceProfiles: VoiceProfile[] =
    effectiveScope.voiceProfilesToCreate.map((profile) => ({
      ...profile,
      id: voiceProfileIdMap.get(profile.id)!,
      characterId: characterIdMap.get(profile.characterId)!,
    }));

  const importedSubtitleStyles: SubtitleStyle[] =
    effectiveScope.subtitleStylesToCreate.map((style) => ({
      ...style,
      id: subtitleStyleIdMap.get(style.id)!,
      name: subtitleStyleNameMap.get(style.id)!,
    }));

  const createdShots: Shot[] = [];
  const retainedTemplates: ShotTemplate[] = [];
  const shotTemplateResults: BuiltProjectResourceImportCandidate['shotTemplateResults'] = [];
  const retainedIds = retainedShotTemplateIds(selections ?? []);
  const occupiedTemplateNames = new Set((targetProject.shotTemplates ?? []).map(item => normalizeResourceName(item.name)));
  const occupiedShotNames = new Set(
    targetProject.shots.map((shot) => normalizeResourceName(shot.name)),
  );
  const remapCharacter = (sourceId: string): string => {
    const targetId = characterIdMap.get(sourceId);
    if (!targetId) {
      throw new Error(`Missing remapped character ID for ${sourceId}.`);
    }
    return targetId;
  };
  const remapExpression = (
    characterSourceId: string,
    expressionSourceId: string,
  ): string => {
    const targetId = characterExpressionIdMaps
      .get(characterSourceId)
      ?.get(expressionSourceId);
    if (!targetId) {
      throw new Error(
        `Missing remapped expression ID for ${expressionSourceId}.`,
      );
    }
    return targetId;
  };
  const remapAction = (
    characterSourceId: string,
    actionSourceId: string,
  ): string => {
    const targetId = characterActionIdMaps
      .get(characterSourceId)
      ?.get(actionSourceId);
    if (!targetId) {
      throw new Error(`Missing remapped action ID for ${actionSourceId}.`);
    }
    return targetId;
  };
  const remapSubtitleStyle = (sourceId: string): string => {
    const targetId = subtitleStyleIdMap.get(sourceId);
    if (!targetId) {
      throw new Error(`Missing remapped subtitle style ID for ${sourceId}.`);
    }
    return targetId;
  };
  // A retained frozen basis may own a Part that is no longer in the
  // Character definition. Give it a remapped identity for this import, but
  // keep it out of the live definition's import provenance map.
  const frozenOnlyPartIdMaps = new Map<string, Map<string, string>>();
  for (const template of allShotSources) {
    for (const layer of template.snapshot.layers) {
      if (layer.source.kind !== 'character') continue;
      const sourceId = layer.source.characterId;
      const partsByOwner = new Map<string, string[]>();
      const partIds = [
        ...(layer.characterAppearance?.rig ? layer.characterAppearance.rig.parts.map(part => part.partId) : []),
        ...(layer.shotMotion?.adaptiveBasis?.parts ?? []).map(part => part.target.partId),
      ];
      partsByOwner.set(sourceId, partIds);
      for (const record of parkedRigRecords(layer)) {
        const owner = record.sourceCharacterId && characterIdMap.has(record.sourceCharacterId) ? record.sourceCharacterId : sourceId;
        const ids = partsByOwner.get(owner) ?? [];
        ids.push(...(record.motion?.adaptiveBasis?.parts ?? []).map(part => part.target.partId), ...Object.keys(record.partSemantics));
        partsByOwner.set(owner, ids);
      }
      for (const [owner, ids] of partsByOwner) for (const partId of ids) {
        if (characterPartIdMaps.get(owner)?.has(partId) || borrowedOnlyPartIdMaps.get(owner)?.has(partId)) continue;
        const frozenIds = frozenOnlyPartIdMaps.get(owner) ?? new Map<string, string>();
        if (!frozenIds.has(partId)) frozenIds.set(partId, allocateId());
        frozenOnlyPartIdMaps.set(owner, frozenIds);
      }
    }
  }

  const remapPart = (
    characterSourceId: string,
    partSourceId: string,
  ): string => {
    const targetId = characterPartIdMaps.get(characterSourceId)?.get(partSourceId)
      ?? borrowedOnlyPartIdMaps.get(characterSourceId)?.get(partSourceId)
      ?? frozenOnlyPartIdMaps.get(characterSourceId)?.get(partSourceId);
    if (!targetId) {
      throw new Error(`Missing remapped part ID for ${partSourceId}.`);
    }
    return targetId;
  };
  const remapMouthPose = (
    characterSourceId: string,
    poseSourceId: string,
  ): string => {
    const targetId = characterMouthPoseIdMaps
      .get(characterSourceId)
      ?.get(poseSourceId);
    if (!targetId) {
      throw new Error(`Missing remapped mouth pose ID for ${poseSourceId}.`);
    }
    return targetId;
  };
  if (closure.compositionIds?.length && sourceProject.fps !== targetProject.fps) {
    throw new Error('可编辑合成要求来源和目标帧率一致。');
  }
  const compositionIdMap = new Map((closure.compositionIds ?? []).map(id => [id, allocateId()]));
  const remapComposition = (id: string) => {
    const mapped = compositionIdMap.get(id);
    if (!mapped) throw new Error(`Missing remapped composition ${id}.`);
    return mapped;
  };
  const sourceCompositions = new Map(sourceProject.compositions?.map(row => [row.id, row]));
  const sourceVoiceProfiles = new Map(sourceProject.voiceProfiles.map(profile => [profile.id, profile]));
  const targetVoiceProfiles = new Map([...targetProject.voiceProfiles, ...importedVoiceProfiles].map(profile => [profile.id, profile]));
  const remapRecordedVoiceProfileHash = (line: Shot['dialogues'][number]): string | undefined => {
    const recorded = line.recordedVoiceProfileHash;
    if (!recorded || recorded === 'unknown' || (!line.audioClipId && !line.preparedAudio) ||
      !line.voiceProfileId || !line.characterId) return recorded;
    const source = sourceVoiceProfiles.get(line.voiceProfileId);
    const targetId = voiceProfileIdMap.get(line.voiceProfileId);
    const target = targetId ? targetVoiceProfiles.get(targetId) : undefined;
    if (!source || !target || source.characterId !== line.characterId ||
      target.characterId !== characterIdMap.get(line.characterId) || voiceProfileHash(source) !== recorded) return recorded;
    // A transfer may change the profile and actor IDs, not the configuration
    // associated with the existing recording. Never promote unknown or stale evidence.
    const remappedSource = voiceProfileHash({ ...source, id: target.id, characterId: target.characterId });
    const targetHash = voiceProfileHash(target);
    return remappedSource === targetHash ? targetHash : recorded;
  };
  const definitionRemap = {
    assetId: remapAsset, animationId: remapAnimation, characterId: remapCharacter,
    expressionId: remapExpression, actionId: remapAction, partId: remapPart, poseId: remapMouthPose,
    subtitleStyleId: remapSubtitleStyle, compositionId: remapComposition,
    compositionChildCharacterId: (id: string, layerId: string) => {
      const layer = sourceCompositions.get(id)?.content.layers.find(row => row.id === layerId);
      return layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    },
    voiceProfileId: (id: string) => {
      const target = voiceProfileIdMap.get(id);
      if (!target) throw new Error(`Missing remapped voice profile ${id}.`);
      return target;
    },
    recordedVoiceProfileHash: remapRecordedVoiceProfileHash,
    parkedCharacterId: (id: string) => characterIdMap.get(id),
    parkedActionId: (owner: string, id: string) => characterActionIdMaps.get(owner)?.get(id),
    parkedExpressionId: (owner: string, id: string) => characterExpressionIdMaps.get(owner)?.get(id),
  };
  if (closure.wholeShotIds?.length && !matchesWholeShotStage(sourceProject, targetProject)) {
    throw new Error('完整镜头要求相同舞台尺寸和帧率。');
  }
  const wholeShotResults: { sourceId: string; targetId: string }[] = [];
  const selectedOrder: readonly ProjectResourceImportSelection[] = selections?.filter(item => item.kind === 'shot-template' || item.kind === 'whole-shot')
    ?? [...closure.shotTemplateIds.map(id => ({ id, kind: 'shot-template' as const })),
      ...(closure.wholeShotIds ?? []).map(id => ({ id, kind: 'whole-shot' as const }))];
  const importedScenes = new Map<string, { definition: SharedSceneDefinition; memberIds: Map<string, string> }>();
  const occupiedSceneNames = new Set((targetProject.sharedScenes ?? []).map(scene => normalizeResourceName(scene.name)));
  const sceneIdFor = (ids: ReadonlyMap<string, string>, id: string) => {
    const target = ids.get(id);
    if (!target) throw new Error(`Missing remapped shared scene identity ${id}.`);
    return target;
  };
  const importScene = (id: string) => {
    const imported = importedScenes.get(id);
    if (imported) return imported;
    const scene = sourceProject.sharedScenes?.find(item => item.id === id);
    if (!scene) throw new Error(`Missing shared scene ${id}.`);
    const memberIds = new Map(scene.members.map(member => [member.memberId, allocateId()]));
    const definition: SharedSceneDefinition = {
      ...scene, id: allocateId(), name: allocateUniqueResourceName(scene.name, occupiedSceneNames).name,
      createdAt: updatedAtIso, updatedAt: updatedAtIso,
      members: scene.members.map(member => ({
        ...member, memberId: sceneIdFor(memberIds, member.memberId),
        ...(member.parentMemberId ? { parentMemberId: sceneIdFor(memberIds, member.parentMemberId) } : {}),
        source: remapShotLayerSourceDefinition(member.source, {
          assetId: remapAsset, animationId: remapAnimation, characterId: remapCharacter, expressionId: remapExpression,
          compositionId: remapComposition,
        }),
      })),
    };
    const mapped = { definition, memberIds };
    importedScenes.set(id, mapped);
    return mapped;
  };
  for (const selection of selections ?? []) if (selection.kind === 'shared-scene') importScene(selection.id);
  const occupiedCompositionNames = new Set(targetProject.compositions?.map(row => normalizeResourceName(row.name)));
  const importedCompositions = [...compositionIdMap].map(([sourceId, id]) => {
    const source = sourceCompositions.get(sourceId)!;
    const content = buildShotFromTemplateSnapshot(rebindShotContentCharacterActions(sourceProject, source.content), {
      allocateId, name: source.content.name, recurringRules: source.content.recurringRules, remap: definitionRemap,
      // Child identities are local to the definition, and are used by exported parameters and parent attachments.
      instanceId: (_kind, sourceId) => sourceId,
    });
    if (source.content.sharedSceneLink) {
      const link = source.content.sharedSceneLink;
      const scene = importScene(link.sharedSceneId);
      content.sharedSceneLink = {
        ...link, sharedSceneId: scene.definition.id,
        memberLayerIds: Object.fromEntries(Object.entries(link.memberLayerIds).map(([member, layer]) => [sceneIdFor(scene.memberIds, member), layer])),
        memberOverrides: Object.fromEntries(Object.entries(link.memberOverrides).map(([member, groups]) => [sceneIdFor(scene.memberIds, member), groups])),
      };
    }
    return { ...source, id, content, name: allocateUniqueResourceName(source.name, occupiedCompositionNames).name,
      createdAt: updatedAtIso, updatedAt: updatedAtIso };
  });
  const importedPrivateActions = new Map<string, CharacterAction[]>();
  const sourceCharactersById = new Map(sourceProject.characters.map(actor => [actor.id, actor]));
  const targetCharactersById = new Map([...targetProject.characters, ...importedCharacters].map(actor => [actor.id, actor]));
  const processedShots = new Set<string>();
  const importedTakeSets: NonNullable<Project['shotTakes']> = [];
  for (const selection of selectedOrder) {
    const { id: templateId, kind } = selection;
    const whole = kind === 'whole-shot';
    const key = kind + ':' + templateId;
    if (processedShots.has(key)) continue;
    processedShots.add(key);
    const template = whole
      ? sourceProject.shots.find(item => item.id === templateId)
      : sourceProject.shotTemplates?.find(item => item.id === templateId);
    if (!template) throw new Error(`Missing source Shot or template ${templateId}.`);
    const sourceTakeSet = whole ? sourceProject.shotTakes?.find(set => set.shotId === templateId) : undefined;
    const sourceLink = whole && 'sharedSceneLink' in template ? template.sharedSceneLink : undefined;
    let layerIds: ReadonlyMap<string, string> = new Map();
    const snapshot: ShotSource['snapshot'] = 'snapshot' in template ? template.snapshot
      : applyWholeShotOverrides(sourceProject, template, selection);
    const retain = !whole && retainedIds.has(templateId);
    const allocatedName = allocateUniqueResourceName(
      retain || whole ? template.name : `${template.name} 镜头`.slice(0, 200),
      retain ? occupiedTemplateNames : occupiedShotNames,
    );
    const instanceIds = new Map<string, string>();
    const instanceId = (kind: string, id: string) => {
      const key = `${kind}:${id}`;
      const existing = instanceIds.get(key);
      if (existing) return existing;
      const mapped = allocateId();
      instanceIds.set(key, mapped);
      return mapped;
    };
    const privateIds = new Map<string, string>();
    const build = (content: ShotSource['snapshot'], captureSceneIds = false) => {
      const carried = new Set<string>();
      if (whole) {
        const layers = new Map(content.layers.map(item => [item.id, item]));
        for (const event of [...content.timelineEvents, ...content.retainedBeyondDuration?.timelineEvents ?? []]) {
          if (event.type !== 'character-action') continue;
          const layer = layers.get(event.layerId);
          if (layer?.source.kind !== 'character') continue;
          const sourceId = layer.source.characterId;
          const sourceActor = sourceCharactersById.get(sourceId);
          const action = sourceActor?.mode === 'adaptive-parts' ? sourceActor.actions?.find(item => item.id === event.actionId) : undefined;
          if (!action || !('kind' in action) || action.instanceScope?.layerId !== event.layerId || !action.originActionId) continue;
          carried.add(action.id);
          if (privateIds.has(action.id)) continue;
          const targetId = remapCharacter(sourceId);
          const owner = targetCharactersById.get(targetId);
          const originId = remapAction(sourceId, action.originActionId);
          if (owner?.mode !== 'adaptive-parts' || !owner.actions?.some(row => row.id === originId))
            throw new Error(`“${action.name}”的共享原动作没有随完整镜头导入。`);
          const carriedActions = importedPrivateActions.get(targetId) ?? [];
          const names = new Set([...owner.actions, ...carriedActions].map(item => normalizeResourceName(item.name)));
          const name = names.has(normalizeResourceName(action.name))
            ? allocateUniqueResourceName(action.name.slice(0, 54), names).name : action.name;
          const newId = allocateId();
          const clean = { ...action, originActionId: undefined, instanceScope: undefined };
          const moved = remapCharacterActions([clean], remapAnimation, id => remapPart(sourceId, id), () => newId).actions?.[0];
          if (!moved || !('kind' in moved)) throw new Error('无法复制完整镜头的私有动作。');
          carriedActions.push({ ...moved, name, originActionId: originId, instanceScope: { layerId: instanceId('layer', event.layerId) } });
          importedPrivateActions.set(targetId, carriedActions);
          privateIds.set(action.id, newId);
        }
      }
      return buildShotFromTemplateSnapshot(rebindShotContentCharacterActions(sourceProject, content, carried), {
        allocateId,
        name: allocatedName.name,
        ...(whole && content.recurringRules?.length ? { recurringRules: content.recurringRules } : {}),
        ...(captureSceneIds && sourceLink ? { onLayerIds: ids => { layerIds = ids; } } : {}),
        ...(whole ? { instanceId } : {}),
        remap: whole ? { ...definitionRemap, actionId: (owner, source) => carried.has(source)
          ? privateIds.get(source)! : remapAction(owner, source) } : definitionRemap,
      });
    };
    const rebased = build(snapshot, true);
    if (sourceTakeSet && !('snapshot' in template)) {
      const activeId = allocateId();
      const alternateById = new Map(alternateShotTakes(sourceProject, template).map(take => [take.id, take.shot]));
      importedTakeSets.push({ shotId: rebased.id, activeId, takes: sourceTakeSet.takes.map(take => {
        if (take.id === sourceTakeSet.activeId) return { id: activeId, name: take.name, overrides: [] };
        const alternate = build(alternateById.get(take.id)!);
        return { id: allocateId(), name: take.name, overrides: shotTakeOverrides(rebased, alternate) };
      }) });
    }
    if (whole) wholeShotResults.push({ sourceId: templateId, targetId: rebased.id });
    else shotTemplateResults.push({ sourceId: templateId, targetId: rebased.id, mode: retain ? 'retain' : 'instantiate' });
    if (!retain) {
      if (sourceLink) {
        const scene = importScene(sourceLink.sharedSceneId);
        rebased.sharedSceneLink = {
          ...sourceLink, sharedSceneId: scene.definition.id,
          memberLayerIds: Object.fromEntries(Object.entries(sourceLink.memberLayerIds)
            .map(([member, layer]) => [sceneIdFor(scene.memberIds, member), sceneIdFor(layerIds, layer)])),
          memberOverrides: Object.fromEntries(Object.entries(sourceLink.memberOverrides)
            .map(([member, groups]) => [sceneIdFor(scene.memberIds, member), groups])),
        };
      }
      createdShots.push(rebased);
    } else {
      const { durationMs, defaultSubtitleStyleId, layers, backgroundLayerId, audioClips, creativeIntents, timelineEvents, camera, retainedBeyondDuration } = rebased;
      retainedTemplates.push({ id: rebased.id, name: rebased.name, createdAt: updatedAtIso, updatedAt: updatedAtIso,
        includeNonDialogueAudio: 'includeNonDialogueAudio' in template && template.includeNonDialogueAudio,
        snapshot: { durationMs, defaultSubtitleStyleId, layers, backgroundLayerId, audioClips, timelineEvents,
          ...(creativeIntents?.length ? { creativeIntents } : {}),
          ...(retainedBeyondDuration ? { retainedBeyondDuration } : {}), ...(camera ? { camera } : {}) } });
    }
  }

  // Strip undefined optional fields cleanly before strict Zod parse.
  const cleanedCharacters = importedCharacters.map((character) => {
    const privateActions = importedPrivateActions.get(character.id);
    const rest = privateActions && character.mode === 'adaptive-parts'
      ? { ...character, actions: [...character.actions ?? [], ...privateActions] } : { ...character };
    if (rest.mode === 'adaptive-parts') {
      if (rest.motionMappings === undefined) delete rest.motionMappings;
      if (rest.universalMotionMappings === undefined) delete rest.universalMotionMappings;
      if (rest.universalMotionActionSources === undefined) delete rest.universalMotionActionSources;
    }
    if (rest.actions === undefined) delete rest.actions;
    return rest;
  });

  const occupiedSegmentNames = new Set((targetProject.animationSegments ?? []).map(item => normalizeResourceName(item.name)));
  const importedSegments: ReusableAnimationSegment[] = [];
  for (const id of closure.animationSegmentIds ?? []) {
    const source = sourceProject.animationSegments?.find(item => item.id === id);
    if (!source) throw new Error(`Missing source animation segment ${id}.`);
    const animationId = remapAnimation(source.animationId);
    const animation = importedAnimations.find(item => item.id === animationId) ?? targetProject.animations.find(item => item.id === animationId);
    if (!animation || source.range.lastFrame >= resolveFlaGraphicPreviewTimeline(animation, true).totalFrames) {
      throw new Error(`The target animation cannot reproduce the source range of “${source.name}”.`);
    }
    const name = allocateUniqueResourceName(source.name, occupiedSegmentNames).name;
    importedSegments.push({ ...source, id: allocateId(), name, animationId });
  }

  const importedMotionPresets: UserMotionPreset[] = [];
  const motionPresetIdMap = new Map<string, string>();
  const occupiedPresetNames = new Set((targetProject.userMotionPresets ?? []).map(item => normalizeResourceName(item.name)));
  for (const id of closure.motionPresetIds ?? []) {
    const source = sourceProject.userMotionPresets?.find(item => item.id === id);
    if (!source) throw new Error(`Missing source motion preset ${id}.`);
    const newId = allocateId();
    motionPresetIdMap.set(source.id, newId);
    importedMotionPresets.push({ ...source, id: newId, name: allocateUniqueResourceName(source.name, occupiedPresetNames).name });
  }
  const importedActionRecipes: ActionRecipe[] = [];
  const occupiedRecipeNames = new Set((targetProject.actionRecipes ?? []).map(item => normalizeResourceName(item.name)));
  for (const id of closure.actionRecipeIds ?? []) {
    const source = sourceProject.actionRecipes?.find(item => item.id === id);
    if (!source) throw new Error(`Missing source action recipe ${id}.`);
    const steps = source.steps.map(step => {
      if (step.kind !== 'motion') return { ...step, id: allocateId() };
      const presetId = motionPresetIdMap.get(step.presetId);
      if (!presetId) throw new Error(`Missing the motion dependency in action recipe “${source.name}”.`);
      return { ...step, id: allocateId(), presetId };
    });
    const ensemble = source.ensemble;
    const ids = ensemble && new Map(ensemble.steps.map(step => [step.id, allocateId()]));
    importedActionRecipes.push({ id: allocateId(), name: allocateUniqueResourceName(source.name, occupiedRecipeNames).name, steps,
      ...(ensemble && ids ? { ensemble: { ...ensemble, steps: ensemble.steps.map(step => ({
        ...step, id: ids.get(step.id)!,
        ...(step.requires ? { requires: step.requires.map(id => ids.get(id)!) } : {}),
        ...(step.kind === 'sound' ? { assetId: remapAsset(step.assetId) } : {}),
        ...(step.kind === 'dialogue' && step.audioAssetId ? { audioAssetId: remapAsset(step.audioAssetId) } : {}),
        ...(step.kind === 'effect' && step.templateAssetId ? { templateAssetId: remapAsset(step.templateAssetId) } : {}),
      })) } } : {}),
    });
  }

  const actionImports = planActionImports(sourceProject, targetProject, selections ?? [], trackBorrowedActions);
  const actorResources = planActorPoseAndSkinImports(sourceProject, targetProject, selections ?? []);
  const actorIssues = [...actionImports.issues, ...actorResources.issues];
  if (actorIssues.length) throw new Error(actorIssues.join('；'));
  const importedActions: NonNullable<BuiltProjectResourceImportCandidate['importedActions']> = [];
  let enrichedBorrowedRhythm = false;
  const targetCharacters = targetProject.characters.map(owner => {
    const enrichments = new Map<string, GaitRhythm[]>();
    const additions = actionImports.plans.filter(plan => plan.characterId === owner.id).flatMap(plan => {
      const source = sharedAction(sourceProject, plan.sourceId)!;
      const sourceOwner = sourceProject.characters.find(item => item.actions?.includes(source))!;
      if (plan.reusedActionId) {
        if (plan.gaitRhythms) enrichments.set(plan.reusedActionId, plan.gaitRhythms);
        importedActions.push({ sourceId: plan.sourceId, characterId: owner.id, actionId: plan.reusedActionId, reused: true });
        return [];
      }
      const mapped = remapCharacterActions([source], remapAnimation, id => plan.partMap[id]!, allocateId, undefined, id => plan.boneMap[id]!).actions![0]!;
      const action = CharacterActionSchema.parse({ ...mapped, name: plan.name });
      importedActions.push({ sourceId: source.id, characterId: owner.id, actionId: action.id });
      if (!trackBorrowedActions) return [action];
      return [{ ...action, borrowedAction: {
        sourceProjectId: sourceProject.id, sourceCharacterId: sourceOwner.id, sourceActionId: source.id,
        sourceProjectUpdatedAt: sourceProject.updatedAt, sourceDefinitionHash: actionDefinitionHash(source),
        targetProjectId: targetProject.id, targetCharacterId: owner.id, targetActionId: action.id,
        bindingHash: actionBindingHash(plan.partMap, plan.boneMap),
        importedContentHash: borrowedActionContentHash(action),
        ...(plan.gaitRhythms ? { gaitRhythms: plan.gaitRhythms } : {}),
      } }];
    });
    additions.push(...importedPrivateActions.get(owner.id) ?? []);
    const resources = actorResources.plans.filter(plan => plan.binding.characterId === owner.id).map(plan =>
      remapActorResource(plan.resource, plan.binding, allocateId(), plan.name, remapAsset));
    const poses = resources.flatMap(item => item.kind === 'character-pose' ? [item.definition] : []);
    const skins = resources.flatMap(item => item.kind === 'character-skin' ? [item.definition] : []);
    if (enrichments.size) enrichedBorrowedRhythm = true;
    const actions = (owner.actions ?? []).map(action => {
      const gaitRhythms = enrichments.get(action.id);
      return 'borrowedAction' in action && action.borrowedAction && gaitRhythms
        ? { ...action, borrowedAction: { ...action.borrowedAction, gaitRhythms } } : action;
    });
    return { ...owner, ...(additions.length || enrichments.size ? { actions: [...actions, ...additions] } : {}),
      ...(owner.mode === 'adaptive-parts' && poses.length ? { bodyPoses: [...(owner.bodyPoses ?? []), ...poses] } : {}),
      ...(owner.mode !== 'composite' && skins.length ? { skins: [...(owner.skins ?? []), ...skins] } : {}) };
  });
  const hasChanges = enrichedBorrowedRhythm || importedCompositions.length > 0 || actorResources.plans.length > 0 || importedScenes.size > 0 || importedActions.some(item => !item.reused) ||
    importedAssets.length > 0 ||
    importedAnimations.length > 0 ||
    cleanedCharacters.length > 0 ||
    importedVoiceProfiles.length > 0 ||
    importedSubtitleStyles.length > 0 ||
    createdShots.length > 0 || retainedTemplates.length > 0 || importedSegments.length > 0 ||
    importedMotionPresets.length > 0 || importedActionRecipes.length > 0 ||
    importedUniversalMotions.length > 0;

  const candidate = hasChanges
    ? ProjectSchema.parse({
        ...targetProject,
        assets: [...targetProject.assets, ...importedAssets],
        animations: [...targetProject.animations, ...importedAnimations],
        characters: [...targetCharacters, ...cleanedCharacters],
        voiceProfiles: [
          ...targetProject.voiceProfiles,
          ...importedVoiceProfiles,
        ],
        subtitleStyles: [
          ...targetProject.subtitleStyles,
          ...importedSubtitleStyles,
        ],
        shots: [...targetProject.shots, ...createdShots],
        ...(importedCompositions.length ? { compositions: [...targetProject.compositions ?? [], ...importedCompositions] } : {}),
        ...(importedTakeSets.length ? { shotTakes: [...targetProject.shotTakes ?? [], ...importedTakeSets] } : {}),
        ...(importedScenes.size ? { sharedScenes: [
          ...targetProject.sharedScenes ?? [], ...[...importedScenes.values()].map(item => item.definition),
        ] } : {}),
        ...(importedMotionPresets.length ? { userMotionPresets: [...targetProject.userMotionPresets ?? [], ...importedMotionPresets] } : {}),
        ...(importedActionRecipes.length ? { actionRecipes: [...targetProject.actionRecipes ?? [], ...importedActionRecipes] } : {}),
        ...(importedSegments.length ? { animationSegments: [...targetProject.animationSegments ?? [], ...importedSegments] } : {}),
        ...(retainedTemplates.length ? { shotTemplates: [...targetProject.shotTemplates ?? [], ...retainedTemplates] } : {}),
        ...(importedUniversalMotions.length
          ? {
              universalMotions: [
                ...(targetProject.universalMotions ?? []),
                ...importedUniversalMotions.map((m) => {
                  const copy = { ...m };
                  if (copy.sourceCharacterId === undefined) delete copy.sourceCharacterId;
                  return copy;
                }),
              ],
            }
          : {}),
        updatedAt: updatedAtIso,
      })
    : targetProject;

  return {
    project: candidate,
    importedAssets,
    reusedAssetIds,
    importedAnimations,
    reusedAnimationIds,
    importedCharacters: cleanedCharacters,
    reusedCharacterIds,
    importedVoiceProfiles,
    importedSubtitleStyles,
    createdShotIds: createdShots.map((shot) => shot.id),
    shotTemplateResults,
    ...(wholeShotResults.length ? { wholeShotResults } : {}),
    ...(compositionIdMap.size ? { compositionResults: [...compositionIdMap].map(([sourceId, targetId]) => ({ sourceId, targetId })) } : {}),
    ...(importedMotionPresets.length ? { importedMotionPresetIds: importedMotionPresets.map(item => item.id) } : {}),
    ...(importedActions.length ? { importedActions } : {}),
    ...(importedActionRecipes.length ? { importedActionRecipeIds: importedActionRecipes.map(item => item.id) } : {}),
    ...(importedSegments.length ? { importedAnimationSegmentIds: importedSegments.map(segment => segment.id) } : {}),
    ...(retainedTemplates.length ? { importedShotTemplateIds: retainedTemplates.map(template => template.id) } : {}),
    assetIdMap,
    animationIdMap,
    characterIdMap,
    characterExpressionIdMaps,
    characterActionIdMaps,
    voiceProfileIdMap,
    characterMouthPoseIdMaps,
    nameConflicts,
  };
}
