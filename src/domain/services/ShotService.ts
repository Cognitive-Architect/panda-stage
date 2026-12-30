import { validateProjectEdit } from '../editor-project-edit';
import { sequencesReferencingShot } from './EditorialSequenceService';
import { withoutDialogueAnchorKey } from '../models/dialogueAnchor';
import { remapBorrowedRigAssets } from '../selectors/layerCharacterAppearance';
import { parkedRigRecords } from '../selectors/parkedRigResources';
import type { ParkedRigPerformance } from '../models/layer';
import type { CharacterNodeId } from '../models/animationCore';
import {
  type Project,
  type CharacterPartVisualSource,
  type Shot,
  type ShotCameraAutoFraming,
  type TimelineEvent,
  type ShotTemplateSnapshot,
} from '../models';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { remapLayerMotionOwner, remapShotMotionOwner } from '../layer-animation';
import { resolveCharacterActionSourceMapping } from '../character-action-source-time';
import { resolveSharedActionForImport } from './ProjectResourceImportReuse';
import { setShotCameraAutoFraming } from '../shot-camera';
import { resizeShotDurationNonDestructive } from './TimelineIntelligenceService';
import {
  applyCameraMotionPreset as applyCameraMotionPresetToProject,
  type ApplyCameraMotionPresetInput,
} from '../camera-motion-presets';

import { captureShotStaging, type ShotStagingSelection } from './ShotStaging';
import { assertShotEditable } from '../models/shotFinal';

export type ShotServiceErrorCode =
  | 'SHOT_NOT_FOUND'
  | 'DUPLICATE_SHOT_NAME'
  | 'INVALID_SHOT_DURATION'
  | 'SHOT_CONTENT_OUT_OF_RANGE'
  | 'INVALID_SHOT_ORDER'
  | 'ID_GENERATION_FAILED'
  | 'SHOT_TEMPLATE_NOT_FOUND'
  | 'DUPLICATE_SHOT_TEMPLATE_NAME';

export class ShotServiceError extends Error {
  constructor(
    readonly code: ShotServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ShotServiceError';
  }
}

export interface CreateShotInput {
  name: string;
  durationMs: number;
}

export interface ShotServiceOptions {
  createId?: () => string;
  now?: () => Date;
}

export type ShotDuplicateMode = 'full' | 'structure-only';

/**
 * Options for `ShotService.duplicate`.
 *
 * WF-06 policy (Issue #1416):
 * - `'structure-only'` keeps staging, camera, parenting, depth, visual effects,
 *   and independent actions while excluding dialogues, dialogue-bound audio and
 *   generated mouth poses.
 * - Non-dialogue audio (BGM/SFX) is excluded by default
 *   (`includeNonDialogueAudio = false`) and can be explicitly retained.
 */
export interface DuplicateShotOptions {
  mode?: ShotDuplicateMode;
  includeNonDialogueAudio?: boolean;
  /** Q36/Q44: Explicitly preserve shared-scene link on duplicated shot (default false = independent copy). */
  preserveSharedSceneLink?: boolean;
}

export interface SaveShotTemplateInput {
  name: string;
  includeNonDialogueAudio?: boolean;
}

export interface CreateShotFromTemplateInput {
  name?: string;
  durationMs?: number;
}

/**
 * The Shot content a named template snapshot or a duplicate carries.
 * Structure-only content has no dialogues; a full duplicate keeps them.
 */
interface ShotContent {
  timelineMarkers?: Shot['timelineMarkers'];
  effectCues?: Shot['effectCues'];
  durationMs: number;
  defaultSubtitleStyleId: string;
  layers: Shot['layers'];
  backgroundLayerId: string | null;
  audioClips: Shot['audioClips'];
  creativeIntents?: Shot['creativeIntents'];
  recurringRules?: Shot['recurringRules'];
  dialogues: Shot['dialogues'];
  dialogueAnchors?: Shot['dialogueAnchors'];
  timelineEvents: Shot['timelineEvents'];
  camera?: Shot['camera'];
  retainedBeyondDuration?: Shot['retainedBeyondDuration'];
}

function normalizedName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function maximumContentEndMs(
  content: Pick<
    Shot,
    'audioClips' | 'creativeIntents' | 'dialogues' | 'timelineEvents' | 'layers' | 'camera'
  >,
): number {
  return Math.max(
    0,
    ...content.audioClips.map((clip) => clip.endMs),
    ...(content.creativeIntents?.map(intent => intent.endMs) ?? []),
    ...content.dialogues.map((dialogue) => Math.max(dialogue.endMs, dialogue.subtitleWindow?.endMs ?? 0)),
    ...content.timelineEvents.map((event) =>
      event.type === 'character-part-attachment' || event.type === 'character-part-order'
        ? event.startMs + 1
        : event.endMs),
    ...content.layers.flatMap((layer) => layer.shotMotion?.tracks.map((track) => track.keys.at(-1)?.timeMs ?? 0) ?? []),
    ...content.layers.map((layer) => layer.depthKeys?.at(-1)?.timeMs ?? 0),
    ...content.layers.map((layer) => layer.parentKeys?.at(-1)?.timeMs ?? 0),
    // #1471 R4: an authored pin-warp pose is content too. Shortening past the
    // last pose must use the same content-end rule instead of accepting a
    // duration that every later pin write is then rejected against.
    ...content.layers.flatMap(
      (layer) => layer.pinWarp?.poses.map((pose) => pose.timeMs) ?? [],
    ),
    content.camera?.keys.at(-1)?.timeMs ?? 0,
    ...(content.camera?.overrides?.map((override) => override.endMs) ?? []),
  );
}

/**
 * Applies the WF-06 retention policy to one Shot without changing identity.
 * Structure-only content always drops dialogues; its non-dialogue audio and
 * generated/dialogue-bound mouth poses follow the explicit options.
 */
function retainShotContent(
  source: Shot,
  mode: ShotDuplicateMode,
  includeNonDialogueAudio: boolean,
): ShotContent {
  const structureOnly = mode === 'structure-only';
  const retainedDialogues = structureOnly ? [] : source.dialogues;
  const removedDialogueAudioClipIds = structureOnly
    ? new Set(
        source.dialogues
          .map((dialogue) => dialogue.audioClipId)
          .filter((id): id is string => id !== undefined),
      )
    : new Set<string>();
  const keepAudio = (clip: Shot['audioClips'][number]) => !structureOnly ||
    (includeNonDialogueAudio && clip.role !== 'dialogue' && !removedDialogueAudioClipIds.has(clip.id));
  const keepEvent = (event: TimelineEvent) => !structureOnly ||
    !(event.type === 'mouth-pose' && (event.origin === 'generated' || event.dialogueId !== undefined));
  const retainedAudioClips = source.audioClips.filter(keepAudio);
  const retainedTimelineEvents = source.timelineEvents.filter(keepEvent);
  const hidden = source.retainedBeyondDuration;

  const retainedIntents = source.creativeIntents?.filter(intent => !structureOnly || includeNonDialogueAudio || intent.kind === 'action');
  return {
    durationMs: source.durationMs,
    defaultSubtitleStyleId: source.defaultSubtitleStyleId,
    layers: source.layers,
    backgroundLayerId: source.backgroundLayerId,
    audioClips: retainedAudioClips,
    ...(retainedIntents?.length ? { creativeIntents: retainedIntents } : {}),
    dialogues: retainedDialogues,
    ...(!structureOnly && source.dialogueAnchors?.length ? { dialogueAnchors: source.dialogueAnchors } : {}),
    timelineEvents: retainedTimelineEvents,
    ...(!structureOnly && source.timelineMarkers?.length ? { timelineMarkers: source.timelineMarkers } : {}),
    ...(!structureOnly && source.effectCues?.length ? { effectCues: source.effectCues } : {}),
    ...(hidden ? { retainedBeyondDuration: { ...hidden, timelineEvents: hidden.timelineEvents.filter(keepEvent),
      audioClips: hidden.audioClips.filter(keepAudio) } } : {}),
    ...(source.camera !== undefined ? { camera: source.camera } : {}),
  };
}

/**
 * Deep-clones retained Shot content with fresh instance identities. Layer
 * parenting, parent keys, camera overrides, motion owners, and character-action
 * time links are remapped to the new IDs; unknown internal references degrade to
 * their safe form instead of leaking the old identity.
 */
type ShotContentIdentity = 'layer' | 'event' | 'audio' | 'dialogue' | 'anchor' | 'camera' | 'intent' | 'rule' | 'marker' | 'effect';

function cloneShotContent(
  content: ShotContent,
  allocateId: () => string,
  onLayerIds?: (ids: ReadonlyMap<string, string>) => void,
  instanceId: (kind: ShotContentIdentity, sourceId: string) => string = allocateId,
): ShotContent {
  const layerIds = new Map(
    content.layers.map((layer) => [layer.id, instanceId('layer', layer.id)]),
  );
  onLayerIds?.(layerIds);
  const hidden = content.retainedBeyondDuration;
  const retainedEvents = (hidden?.timelineEvents ?? []).filter(event => layerIds.has(event.layerId));
  const allEvents = [...content.timelineEvents, ...retainedEvents];
  const instanceIds = (kind: ShotContentIdentity, items: readonly { id: string }[]) => new Map(
    [...new Set(items.map(item => item.id))].map(id => [id, instanceId(kind, id)]),
  );
  const audioClipIds = instanceIds('audio', [...content.audioClips, ...(hidden?.audioClips ?? [])]);
  const markerIds = instanceIds('marker', content.timelineMarkers ?? []);
  const dialogueIds = instanceIds('dialogue', content.dialogues);
  const eventIds = instanceIds('event', [...allEvents, ...content.layers.flatMap(layer => parkedRigRecords(layer)
    .flatMap(record => [...record.events, ...(record.expressionEvents ?? []), ...(record.skinEvents ?? [])]))]);
  const cameraOverrideIds = new Map(
    (content.camera?.overrides ?? []).map((override) => [
      override.id,
      instanceId('camera', override.id),
    ]),
  );

  const retainedCharacterLayerIds = new Set(
    content.layers
      .filter((layer) => layer.source.kind === 'character')
      .map((layer) => layer.id),
  );
  const retainedCharacterActionEventOwners = new Map<string, string>();
  for (const event of allEvents) {
    if (event.type === 'character-action') {
      retainedCharacterActionEventOwners.set(event.id, event.layerId);
    }
  }

  const anchorIds = new Map((content.dialogueAnchors ?? []).map(anchor => [anchor.id, instanceId('anchor', anchor.id)]));
  const remapAnchorKey = <K extends { dialogueAnchorId?: string }>(key: K): K => {
    const id = key.dialogueAnchorId && anchorIds.get(key.dialogueAnchorId);
    return id ? { ...key, dialogueAnchorId: id } : withoutDialogueAnchorKey(key);
  };
  const dialogueAnchors = (content.dialogueAnchors ?? []).flatMap(anchor => {
    const dialogueId = dialogueIds.get(anchor.dialogueId);
    if (!dialogueId) return [];
    const target = anchor.target;
    if (target.kind === 'event' && !eventIds.has(target.eventId)) return [];
    if (target.kind === 'motion' && !layerIds.has(target.layerId)) return [];
    return [{ ...anchor, id: anchorIds.get(anchor.id)!, dialogueId, target: target.kind === 'event'
      ? { ...target, eventId: eventIds.get(target.eventId)! }
      : target.kind === 'motion' ? { ...target, layerId: layerIds.get(target.layerId)! } : target }];
  });

  const remapParentKey = (key: ParentKey): ParentKey => {
    const parentLayerId = key.parentLayerId ? (layerIds.get(key.parentLayerId) ?? null) : null;
    const nextKey = { ...key, parentLayerId };
    if (parentLayerId === null) delete nextKey.parentAttachment;
    return nextKey;
  };
  const cloneAudio = (clip: Shot['audioClips'][number]) => ({ ...structuredClone(clip), id: audioClipIds.get(clip.id)! });
  const cloneEvent = (event: TimelineEvent): TimelineEvent => {
    const cloned = structuredClone(event);
    return { ...cloned, id: eventIds.get(event.id)!, layerId: layerIds.get(event.layerId)!,
      ...(cloned.type === 'mouth-pose' && cloned.dialogueId ? { dialogueId: dialogueIds.get(cloned.dialogueId)! } : {}) };
  };

  const camera = content.camera
    ? (() => {
        const clonedCamera = structuredClone(content.camera);
        clonedCamera.keys = clonedCamera.keys.map(remapAnchorKey);
        if (clonedCamera.overrides) {
          clonedCamera.overrides = clonedCamera.overrides.map((override) => ({
            ...override,
            id: cameraOverrideIds.get(override.id)!,
          }));
        }
        return clonedCamera;
      })()
    : undefined;

  return {
    durationMs: content.durationMs,
    defaultSubtitleStyleId: content.defaultSubtitleStyleId,
    layers: content.layers.map((layer) => {
      const cloned = structuredClone(layer);
      delete cloned.creativeActionBindings;
      delete cloned.contactPasses;
      delete cloned.ordinaryPopShakes;
      if (cloned.shotMotion) cloned.shotMotion.tracks = cloned.shotMotion.tracks.map(track => ({
        ...track, keys: track.keys.map(remapAnchorKey),
      }));
      const layerId = layerIds.get(layer.id)!;
      if (cloned.parentLayerId !== undefined) {
        const remappedParentId = layerIds.get(cloned.parentLayerId);
        if (remappedParentId !== undefined) {
          cloned.parentLayerId = remappedParentId;
        } else {
          delete cloned.parentLayerId;
          delete cloned.parentAttachment;
          delete cloned.parentSpaceOffset;
        }
      }
      if (cloned.parentKeys) {
        cloned.parentKeys = cloned.parentKeys.map(remapParentKey);
      }
      if (cloned.animationTimeLink) {
        const link = cloned.animationTimeLink;
        const remappedSourceLayerId = layerIds.get(link.sourceLayerId);
        const remappedEventId = eventIds.get(link.eventId);
        const validTarget =
          remappedSourceLayerId !== undefined &&
          remappedEventId !== undefined &&
          retainedCharacterLayerIds.has(link.sourceLayerId) &&
          retainedCharacterActionEventOwners.get(link.eventId) ===
            link.sourceLayerId;
        if (validTarget) {
          cloned.animationTimeLink = {
            ...link,
            sourceLayerId: remappedSourceLayerId,
            eventId: remappedEventId,
          };
        } else {
          delete cloned.animationTimeLink;
        }
      }
      if (cloned.parkedRigParents) {
        const entries = cloned.parkedRigParents.flatMap(entry => {
          const parentId = layerIds.get(entry.parentId);
          return parentId ? [{ ...entry, parentId }] : [];
        });
        if (entries.length) cloned.parkedRigParents = entries;
        else delete cloned.parkedRigParents;
      }
      if (cloned.parkedRigActionLink) {
        const link = cloned.parkedRigActionLink;
        const sourceLayerId = layerIds.get(link.sourceLayerId), eventId = eventIds.get(link.eventId);
        if (sourceLayerId && eventId) cloned.parkedRigActionLink = { ...link, sourceLayerId, eventId };
        else delete cloned.parkedRigActionLink;
      }
      if (cloned.particleEmitter) {
        const emitter = cloned.particleEmitter;
        const anchorId = emitter.anchor && layerIds.get(emitter.anchor.layerId);
        const remapDriver = { event: eventIds, audio: audioClipIds, dialogue: dialogueIds, 'dialogue-anchor': anchorIds, marker: markerIds };
        const driverId = emitter.driver && remapDriver[emitter.driver.kind].get(emitter.driver.id);
        cloned.particleEmitter = { ...emitter,
          ...(emitter.anchor ? { anchor: anchorId ? { ...emitter.anchor, layerId: anchorId } : undefined } : {}),
          ...(emitter.driver && driverId ? { driver: { ...emitter.driver, id: driverId } } : {}),
        };
      }
      if (cloned.adjustment) {
        const scope = cloned.adjustment.scope;
        const ids = scope.layerIds?.flatMap(id => layerIds.get(id) ?? []);
        const mask = scope.kind === 'mask' ? layerIds.get(scope.maskLayerId) : undefined;
        if ((scope.layerIds && !ids?.length) || (scope.kind === 'mask' && !mask)) delete cloned.adjustment;
        else cloned.adjustment = { ...cloned.adjustment, scope: scope.kind === 'objects' ? { kind: 'objects', layerIds: ids! }
          : scope.kind === 'mask' ? { kind: 'mask', maskLayerId: mask!, ...(ids ? { layerIds: ids } : {}) }
          : { kind: 'below', ...(ids ? { layerIds: ids } : {}) } };
      }
      if (cloned.maskTargets) {
        cloned.maskTargets = cloned.maskTargets
          .map((id) => layerIds.get(id))
          .filter((id): id is string => id !== undefined);
      }
      return {
        ...cloned,
        id: layerId,
        ...remapLayerMotionOwner(cloned, layerId),
        ...(() => {
          const [parkedRigPerformance, ...rest] = parkedRigRecords(cloned).map(record => ({ ...record,
            motion: record.motion ? remapShotMotionOwner({ ...record.motion,
              tracks: record.motion.tracks.map(track => ({ ...track, keys: track.keys.map(remapAnchorKey) })),
            }, layerId) : undefined,
            events: record.events.map(event => ({ ...event, id: eventIds.get(event.id)!, layerId })),
            ...(record.expressionEvents ? { expressionEvents: record.expressionEvents.map(event =>
              ({ ...event, id: eventIds.get(event.id)!, layerId })) } : {}),
            ...(record.skinEvents ? { skinEvents: record.skinEvents.map(event =>
              ({ ...event, id: eventIds.get(event.id)!, layerId })) } : {}),
          }));
          return { ...(parkedRigPerformance ? { parkedRigPerformance } : {}), ...(rest.length ? { parkedRigBacklog: rest } : {}) };
        })(),
      };
    }),
    backgroundLayerId:
      content.backgroundLayerId === null
        ? null
        : (layerIds.get(content.backgroundLayerId) ?? null),
    audioClips: content.audioClips.map(cloneAudio),
    ...(content.creativeIntents?.length ? { creativeIntents: content.creativeIntents.map(intent => ({
      ...intent, id: instanceId('intent', intent.id), ...(intent.kind === 'action' ? { layerId: layerIds.get(intent.layerId)! } : {}),
    })) } : {}),
    ...(content.recurringRules?.length ? { recurringRules: content.recurringRules.map(rule => {
      const layerId = layerIds.get(rule.layerId);
      if (!layerId) throw new Error(`周期表演规则“${rule.name}”的目标图层不存在。`);
      return { ...rule, id: instanceId('rule', rule.id), layerId };
    }) } : {}),
    ...(dialogueAnchors.length ? { dialogueAnchors } : {}),
    dialogues: content.dialogues.map((dialogue) => ({
      ...structuredClone(dialogue),
      id: dialogueIds.get(dialogue.id)!,
      ...(typeof dialogue.speakerLayerId === 'string'
        ? { speakerLayerId: layerIds.get(dialogue.speakerLayerId) ?? null }
        : {}),
      ...(dialogue.voiceSplice ? { voiceSplice: {
        ...dialogue.voiceSplice,
        original: cloneAudio(dialogue.voiceSplice.original),
        clips: dialogue.voiceSplice.clips.map(cloneAudio),
        replacementClipId: audioClipIds.get(dialogue.voiceSplice.replacementClipId)!,
        beforeGeneratedMouthPoses: dialogue.voiceSplice.beforeGeneratedMouthPoses?.flatMap(id => eventIds.get(id) ?? []),
      } } : {}),
      audioClipId:
        dialogue.audioClipId === undefined
          ? undefined
          : audioClipIds.get(dialogue.audioClipId),
    })),
    ...(content.timelineMarkers?.length ? { timelineMarkers: content.timelineMarkers.map(marker => {
      const { comicInstance: sourceReceipt, ...nativeMarker } = marker; void sourceReceipt;
      const footContact = marker.footContact;
      const layerId = footContact && layerIds.get(footContact.layerId);
      return { ...nativeMarker, id: markerIds.get(marker.id)!,
        ...(footContact ? { footContact: layerId ? { ...footContact, layerId } : undefined } : {}) };
    }) } : {}),
    ...(content.effectCues?.length ? { effectCues: content.effectCues.flatMap(cue => {
      const ids = { event: eventIds, audio: audioClipIds, dialogue: dialogueIds, 'dialogue-anchor': anchorIds, marker: markerIds };
      const id = ids[cue.driver.kind].get(cue.driver.id);
      if (!id) return [];
      const remap = (items: string[], map: ReadonlyMap<string, string>) => items.flatMap(id => map.get(id) ?? []);
      return [{ ...cue, id: instanceId('effect', cue.id), driver: { ...cue.driver, id },
        layerIds: remap(cue.layerIds, layerIds), eventIds: remap(cue.eventIds, eventIds), audioClipIds: remap(cue.audioClipIds, audioClipIds),
        ...(cue.lockedAudioClipIds ? { lockedAudioClipIds: remap(cue.lockedAudioClipIds, audioClipIds) } : {}),
        ...(cue.sourceLayerId ? { sourceLayerId: layerIds.get(cue.sourceLayerId) } : {}),
        ...(cue.anchorLayerId ? { anchorLayerId: layerIds.get(cue.anchorLayerId) } : {}),
        ...(cue.dialogueIds ? { dialogueIds: remap(cue.dialogueIds, dialogueIds) } : {}),
        ...(cue.parentKeys ? { parentKeys: cue.parentKeys.flatMap(ref => {
          const layerId = layerIds.get(ref.layerId);
          return layerId ? [{ ...ref, layerId }] : [];
        }) } : {}),
      }];
    }) } : {}),
    timelineEvents: content.timelineEvents.map(cloneEvent),
    ...(hidden ? { retainedBeyondDuration: {
      timelineEvents: retainedEvents.map(cloneEvent),
      audioClips: hidden.audioClips.map(cloneAudio),
      motionKeys: hidden.motionKeys.filter(entry => layerIds.has(entry.layerId)).map(entry => {
        const layerId = layerIds.get(entry.layerId)!;
        return { ...entry, layerId, target: { ...entry.target, layerId }, key: remapAnchorKey(structuredClone(entry.key)) };
      }),
      cameraKeys: hidden.cameraKeys.map(key => remapAnchorKey(structuredClone(key))),
      ...(hidden.depthKeys ? { depthKeys: hidden.depthKeys.filter(entry => layerIds.has(entry.layerId)).map(entry => ({
        ...entry, layerId: layerIds.get(entry.layerId)!, key: remapAnchorKey(structuredClone(entry.key)),
      })) } : {}),
      ...(hidden.parentKeys ? { parentKeys: hidden.parentKeys.filter(entry => layerIds.has(entry.layerId)).map(entry => ({
        ...entry, layerId: layerIds.get(entry.layerId)!, key: remapParentKey(structuredClone(entry.key)),
      })) } : {}),
      ...(hidden.controllerKeys ? { controllerKeys: hidden.controllerKeys.filter(entry => layerIds.has(entry.layerId)).map(entry => ({
        ...entry, layerId: layerIds.get(entry.layerId)!, key: remapAnchorKey(structuredClone(entry.key)),
      })) } : {}),
    } } : {}),
    ...(camera !== undefined ? { camera } : {}),
  };
}

/** Copyable shot content can only reference shared actions. */
export function rebindShotContentCharacterActions<T extends Pick<Shot, 'layers' | 'timelineEvents' | 'retainedBeyondDuration'>>(
  project: Pick<Project, 'characters'>,
  content: T,
  carriedPrivateActions?: ReadonlySet<string>,
): T {
  const layersById = new Map(content.layers.map((layer) => [layer.id, layer]));
  const characters = new Map(project.characters.map((character) => [character.id, character]));
  const removedEvents = new Set<string>();
  const rebindEvent = (event: TimelineEvent): TimelineEvent[] => {
    if (event.type !== 'character-action') return [event];
    const source = layersById.get(event.layerId)?.source;
    const character = source?.kind === 'character' ? characters.get(source.characterId) : undefined;
    const actions = new Map(character?.actions?.map((action) => [action.id, action]));
    const original = actions.get(event.actionId);
    if (original && 'instanceScope' in original && original.instanceScope?.layerId === event.layerId &&
        carriedPrivateActions?.has(original.id)) return [event];
    const shared = original && resolveSharedActionForImport(original, actions);
    if (!shared) {
      removedEvents.add(event.id);
      return [];
    }
    if (shared.id === event.actionId) return [event];
    if ('kind' in shared && resolveCharacterActionSourceMapping(event, shared).supported) {
      return [{ ...event, actionId: shared.id }];
    }
    // A private segment can have keys beyond the shared action's extent.
    // Keep the placement and fall back to the shared action's default playback.
    const { sourceStartMs, sourceEndMs, playbackRate, loop, ...placement } = event;
    void sourceStartMs;
    void sourceEndMs;
    void playbackRate;
    void loop;
    return [{ ...placement, actionId: shared.id }];
  };
  const timelineEvents = content.timelineEvents.flatMap(rebindEvent);
  const hidden = content.retainedBeyondDuration;
  const retainedBeyondDuration = hidden && { ...hidden, timelineEvents: hidden.timelineEvents.flatMap(rebindEvent) };
  const layers = removedEvents.size === 0 ? content.layers : content.layers.map((layer) => {
    if (!layer.animationTimeLink || !removedEvents.has(layer.animationTimeLink.eventId)) return layer;
    const next = { ...layer };
    delete next.animationTimeLink;
    return next;
  });
  return { ...content, timelineEvents, layers, ...(retainedBeyondDuration ? { retainedBeyondDuration } : {}) };
}

/**
 * Definition-level ID remap used when a template snapshot comes from another
 * project. Instance identities are still allocated by the instantiator; this
 * mapping only rewrites references to project definitions/media.
 */
export interface ShotTemplateDefinitionRemap {
  assetId: (sourceId: string) => string;
  animationId: (sourceId: string) => string;
  compositionId: (sourceId: string) => string;
  compositionChildCharacterId: (compositionId: string, layerId: string) => string | undefined;
  characterId: (sourceId: string) => string;
  expressionId: (characterSourceId: string, expressionSourceId: string) => string;
  actionId: (characterSourceId: string, actionSourceId: string) => string;
  partId: (characterSourceId: string, partSourceId: string) => string;
  poseId: (characterSourceId: string, poseSourceId: string) => string;
  subtitleStyleId: (sourceId: string) => string;
  voiceProfileId: (sourceId: string) => string;
  recordedVoiceProfileHash: (source: Shot['dialogues'][number]) => string | undefined;
  parkedCharacterId: (sourceId: string) => string | undefined;
  parkedExpressionId: (characterId: string, sourceId: string) => string | undefined;
  parkedActionId: (characterId: string, sourceId: string) => string | undefined;
}

type ShotLayer = Shot['layers'][number];
type ParentAttachmentTarget = NonNullable<ShotLayer['parentAttachment']>['target'];
type ParentKey = NonNullable<ShotLayer['parentKeys']>[number];

function remapAttachmentTargetDefinition(
  target: ParentAttachmentTarget,
  parentCharacterSourceId: string | undefined,
  remap: Partial<ShotTemplateDefinitionRemap>,
): ParentAttachmentTarget {
  if (
    target.kind !== 'character-part' ||
    parentCharacterSourceId === undefined ||
    !remap.partId
  ) {
    return target;
  }
  return {
    kind: 'character-part',
    partId: remap.partId(parentCharacterSourceId, target.partId),
  };
}

function remapMotionTargetDefinition(
  target: NonNullable<ShotLayer['shotMotion']>['tracks'][number]['target'],
  owner: string | undefined,
  remap: Partial<ShotTemplateDefinitionRemap>,
) {
  if (!owner || !remap.partId) return target;
  if (target.kind === 'character-part') return { ...target, partId: remap.partId(owner, target.partId) };
  if (target.kind === 'character-node' && target.nodeId.startsWith('part:')) return {
    ...target, nodeId: ('part:' + remap.partId(owner, target.nodeId.slice(5))) as CharacterNodeId,
  };
  return target;
}

/** Remap definition references while preserving the Layer-owned Shot key data. */
function remapMotionDefinitions(
  motion: NonNullable<ShotLayer['shotMotion']>,
  ownerCharacterSourceId: string | undefined,
  remap: Partial<ShotTemplateDefinitionRemap>,
): NonNullable<ShotLayer['shotMotion']> {
  const remapPart = (partId: string): string =>
    ownerCharacterSourceId !== undefined && remap.partId ? remap.partId(ownerCharacterSourceId, partId) : partId;
  const remapNode = (nodeId: CharacterNodeId): CharacterNodeId =>
    nodeId.startsWith('part:') ? ('part:' + remapPart(nodeId.slice(5))) as CharacterNodeId : nodeId;
  const { graphicBasis, adaptiveBasis, nodeBases } = motion;
  return {
    ...motion,
    ...(graphicBasis && remap.animationId ? {
      graphicBasis: { ...graphicBasis, animationId: remap.animationId(graphicBasis.animationId) },
    } : {}),
    ...(adaptiveBasis ? {
      adaptiveBasis: {
        ...adaptiveBasis,
        parts: adaptiveBasis.parts.map((basis) => {
          const visual = basis.visualSource;
          return {
            ...basis,
            target: { ...basis.target, partId: remapPart(basis.target.partId) },
            visualSource: visual.kind === 'image'
              ? { ...visual, assetId: remap.assetId?.(visual.assetId) ?? visual.assetId }
              : { ...visual, animationId: remap.animationId?.(visual.animationId) ?? visual.animationId },
          };
        }),
      },
    } : {}),
    ...(nodeBases ? {
      nodeBases: nodeBases.map((basis) => ({
        ...basis, target: { ...basis.target, nodeId: remapNode(basis.target.nodeId) },
      })),
    } : {}),
    tracks: motion.tracks.map(track => ({
      ...track, target: remapMotionTargetDefinition(track.target, ownerCharacterSourceId, remap),
    })),
  };
}

function remapPartVisualSource(
  source: CharacterPartVisualSource,
  remap: Partial<ShotTemplateDefinitionRemap>,
): CharacterPartVisualSource {
  return source.kind === 'image'
    ? { ...source, assetId: remap.assetId?.(source.assetId) ?? source.assetId }
    : { ...source, animationId: remap.animationId?.(source.animationId) ?? source.animationId };
}

export function remapShotLayerSourceDefinition(
  source: Shot['layers'][number]['source'],
  remap: Partial<ShotTemplateDefinitionRemap>,
): Shot['layers'][number]['source'] {
  switch (source.kind) {
    case 'composition':
      return remap.compositionId ? { ...source, compositionId: remap.compositionId(source.compositionId) } : source;
    case 'asset':
      return remap.assetId
        ? { ...source, assetId: remap.assetId(source.assetId) }
        : source;
    case 'video':
      if (!remap.assetId) return source;
      return {
        ...source,
        assetId: remap.assetId(source.assetId),
        ...(source.audioAssetId !== undefined
          ? { audioAssetId: remap.assetId(source.audioAssetId) }
          : {}),
      };
    case 'animation':
      return remap.animationId
        ? { ...source, animationId: remap.animationId(source.animationId) }
        : source;
    case 'character': {
      if (!remap.characterId && !remap.expressionId) return source;
      const characterId = remap.characterId
        ? remap.characterId(source.characterId)
        : source.characterId;
      const expressionId =
        source.expressionId !== undefined && remap.expressionId
          ? remap.expressionId(source.characterId, source.expressionId)
          : source.expressionId;
      return {
        ...source,
        characterId,
        ...(expressionId !== undefined ? { expressionId } : {}),
      };
    }
    case 'control':
    case 'particle':
      return source;
  }
}

/**
 * Builds an independent Shot from a template snapshot. Unlike
 * `createShotFromTemplate`, the snapshot may come from another project, so an
 * optional definition remap rewrites character/expression/action/animation/
 * asset/subtitle-style references before fresh instance identities are
 * allocated.
 */
export function buildShotFromTemplateSnapshot(
  snapshot: ShotTemplateSnapshot & Partial<Pick<Shot, 'dialogues' | 'dialogueAnchors' | 'timelineMarkers' | 'effectCues'>>,
  options: {
    allocateId: () => string;
    name: string;
    durationMs?: number;
    remap?: Partial<ShotTemplateDefinitionRemap>;
    /** Complete Shot import only; stored templates never own recurring rules. */
    recurringRules?: Shot['recurringRules'];
    onLayerIds?: (ids: ReadonlyMap<string, string>) => void;
    /** Preserve shared instance identity when cloning multiple takes of the same Shot. */
    instanceId?: (kind: ShotContentIdentity, sourceId: string) => string;
  },
): Shot {
  const remap = options.remap ?? {};
  const snapshotLayerById = new Map(
    snapshot.layers.map((layer) => [layer.id, layer]),
  );
  const layerCharacterSource = new Map<string, string>();
  for (const layer of snapshot.layers) {
    if (layer.source.kind === 'character') {
      layerCharacterSource.set(layer.id, layer.source.characterId);
    }
  }
  const parentCharacterSourceId = (
    parentLayerId: string | null | undefined,
  ): string | undefined => {
    if (!parentLayerId) return undefined;
    const parent = snapshotLayerById.get(parentLayerId);
    return parent?.source.kind === 'character'
      ? parent.source.characterId
      : undefined;
  };
  const remapParentTarget = (target: ParentAttachmentTarget, parentId: string | null | undefined) => {
    if (target.kind === 'composition-child' && target.inner?.kind === 'character-part' && parentId) {
      const source = snapshotLayerById.get(parentId)?.source;
      const actor = source?.kind === 'composition' && remap.compositionChildCharacterId?.(source.compositionId, target.layerId);
      if (actor && remap.partId) return { ...target, inner: { ...target.inner, partId: remap.partId(actor, target.inner.partId) } };
    }
    return remapAttachmentTargetDefinition(target, parentCharacterSourceId(parentId), remap);
  };
  const remapEvent = (event: TimelineEvent): TimelineEvent => {
    const characterSourceId = layerCharacterSource.get(event.layerId);
    if (event.type === 'character-part-attachment' && characterSourceId) {
      const { attachment } = event;
      return {
        ...event,
        partId: remap.partId?.(characterSourceId, event.partId) ?? event.partId,
        attachment: attachment.kind === 'source'
          ? { ...attachment, visual: { ...attachment.visual, source: remapPartVisualSource(attachment.visual.source, remap) } }
          : attachment,
      };
    }
    if (event.type === 'character-part-order' && characterSourceId) {
      return {
        ...event,
        partId: remap.partId?.(characterSourceId, event.partId) ?? event.partId,
      };
    }
    if (event.type === 'expression' && remap.expressionId && characterSourceId) {
      return {
        ...event,
        expressionId: remap.expressionId(characterSourceId, event.expressionId),
      };
    }
    if (event.type === 'character-action' && remap.actionId && characterSourceId) {
      return {
        ...event,
        actionId: remap.actionId(characterSourceId, event.actionId),
        ...(event.mask?.partIds && remap.partId
          ? {
              mask: {
                ...event.mask,
                partIds: event.mask.partIds.map((pid) => remap.partId!(characterSourceId, pid)),
              },
            }
          : {}),
      };
    }
    if (
      (event.type === 'graphic-frame' || event.type === 'graphic-playback') &&
      remap.animationId
    ) {
      return { ...event, animationId: remap.animationId(event.animationId) };
    }
    if (event.type === 'mouth-pose' && remap.poseId && characterSourceId) {
      return {
        ...event,
        poseId: remap.poseId(characterSourceId, event.poseId),
      };
    }
    return event;
  };
  const remapAudio = (clip: Shot['audioClips'][number]) =>
    remap.assetId ? { ...clip, assetId: remap.assetId(clip.assetId) } : clip;
  const remapParentDefinition = (key: ParentKey): ParentKey => key.parentAttachment ? {
    ...key, parentAttachment: { ...key.parentAttachment, target: remapParentTarget(key.parentAttachment.target, key.parentLayerId) },
  } : key;
  const content: ShotContent = {
    durationMs: options.durationMs ?? snapshot.durationMs,
    defaultSubtitleStyleId: remap.subtitleStyleId
      ? remap.subtitleStyleId(snapshot.defaultSubtitleStyleId)
      : snapshot.defaultSubtitleStyleId,
    layers: snapshot.layers.map((layer) => {
      const characterSourceId =
        layer.source.kind === 'character'
          ? layer.source.characterId
          : undefined;
      const parentAttachment = layer.parentAttachment
        ? {
            ...layer.parentAttachment,
            target: remapParentTarget(layer.parentAttachment.target, layer.parentLayerId),
          }
        : undefined;
      const parentKeys = layer.parentKeys?.map(remapParentDefinition);
      const shotMotion = layer.shotMotion
        ? remapMotionDefinitions(layer.shotMotion, characterSourceId, remap)
        : undefined;
      const characterPartOverrides = characterSourceId && layer.characterPartOverrides
        ? Object.fromEntries(Object.entries(layer.characterPartOverrides).map(([partId, override]) => {
            const visual = override.visual;
            return [
              remap.partId?.(characterSourceId, partId) ?? partId,
              visual ? {
                ...override,
                visual: {
                  ...visual,
                  source: remapPartVisualSource(visual.source, remap),
                },
              } : override,
            ];
          }))
        : undefined;
      const scoped = layer.characterAppearance;
      const assetId = (id: string) => remap.assetId?.(id) ?? id;
      const borrowed = scoped?.rig && remapBorrowedRigAssets(scoped.rig, assetId);
      const characterAppearance = scoped && characterSourceId ? {
        ...scoped,
        ...(scoped.whole ? { whole: { ...scoped.whole, assetId: assetId(scoped.whole.assetId) } } : {}),
        ...(scoped.rigless ? { rigless: { ...scoped.rigless, assetId: assetId(scoped.rigless.assetId) } } : {}),
        ...(borrowed ? { rig: {
          ...borrowed,
          parts: borrowed.parts.map(part => ({ ...part,
            partId: remap.partId?.(characterSourceId, part.partId) ?? part.partId })),
          bones: borrowed.bones?.map(bone => ({
            ...bone, ...(bone.partId ? { partId: remap.partId?.(characterSourceId, bone.partId) ?? bone.partId } : {}),
          })),
        } } : {}),
        ...(scoped.mouthOpenAssetId ? { mouthOpenAssetId: assetId(scoped.mouthOpenAssetId) } : {}),
        ...(scoped.expressionImages ? { expressionImages: Object.fromEntries(Object.entries(scoped.expressionImages)
          .map(([id, image]) => [remap.expressionId?.(characterSourceId, id) ?? id, assetId(image)])) } : {}),
        ...(scoped.poseImages ? { poseImages: Object.fromEntries(Object.entries(scoped.poseImages)
          .map(([id, image]) => [remap.poseId?.(characterSourceId, id) ?? id, assetId(image)])) } : {}),
        ...(scoped.partImages ? { partImages: Object.fromEntries(Object.entries(scoped.partImages)
          .map(([id, visual]) => [remap.partId?.(characterSourceId, id) ?? id, { ...visual, assetId: assetId(visual.assetId) }])) } : {}),
      } : undefined;
      const mapParked = (parked: ParkedRigPerformance): ParkedRigPerformance => {
        const owner = parked.sourceCharacterId ?? characterSourceId;
        const mappedOwner = owner && (remap.parkedCharacterId ? remap.parkedCharacterId(owner) : remap.characterId?.(owner));
        // V62 can include a historical actor no longer available in the source
        // project. Keep that provenance rather than rebinding it to the current actor.
        const definitionOwner = remap.parkedCharacterId && !mappedOwner ? undefined : owner;
        const partId = (id: string) => definitionOwner ? remap.partId?.(definitionOwner, id) ?? id : id;
        return {
          ...parked,
          ...(parked.sourceCharacterId && mappedOwner ? { sourceCharacterId: mappedOwner } : {}),
          ...(parked.motion ? { motion: remapMotionDefinitions(parked.motion, definitionOwner, remap) } : {}),
          partSemantics: Object.fromEntries(Object.entries(parked.partSemantics).map(([id, value]) => [partId(id), value])),
          ...(parked.registeredPartImages ? { registeredPartImages: Object.fromEntries(Object.entries(parked.registeredPartImages)
            .map(([id, value]) => [partId(id), assetId(value)])) } : {}),
          partRest: Object.fromEntries(Object.entries(parked.partRest).map(([id, value]) => [partId(id), value])),
          boneParts: Object.fromEntries(Object.entries(parked.boneParts).map(([id, value]) => [id, partId(value)])),
          ...(parked.appearancePartImages ? { appearancePartImages: Object.fromEntries(Object.entries(parked.appearancePartImages)
            .map(([id, visual]) => [partId(id), { ...visual, assetId: assetId(visual.assetId) }])) } : {}),
          ...(parked.overrides ? { overrides: Object.fromEntries(Object.entries(parked.overrides).map(([id, override]) =>
            [partId(id), override.visual ? { ...override, visual: { ...override.visual,
              source: remapPartVisualSource(override.visual.source, remap) } } : override])) } : {}),
          events: parked.events.map(event => event.type === 'character-action'
            ? { ...event, actionId: owner ? remap.parkedActionId?.(owner, event.actionId) ?? event.actionId : event.actionId }
            : { ...event, partId: partId(event.partId), attachment: event.attachment.kind === 'source'
              ? { ...event.attachment, visual: { ...event.attachment.visual,
                source: remapPartVisualSource(event.attachment.visual.source, remap) } } : event.attachment }),
          ...(parked.expressionEvents ? { expressionEvents: parked.expressionEvents.map(event => ({
            ...event, expressionId: owner ? remap.parkedExpressionId?.(owner, event.expressionId) ?? event.expressionId : event.expressionId,
          })) } : {}),
        };
      };
      const [parkedRigPerformance, ...parkedRigBacklog] = parkedRigRecords(layer).map(mapParked);
      const emitter = layer.particleEmitter;
      const appearance = emitter?.appearance;
      const anchor = emitter?.anchor;
      const actor = anchor && layerCharacterSource.get(anchor.layerId);
      const particleEmitter = emitter ? { ...emitter,
        ...(appearance?.kind === 'sequence' && remap.assetId ? { appearance: { ...appearance, assetIds: appearance.assetIds.map(remap.assetId) } } : {}),
        ...(appearance?.kind === 'graphic' && remap.animationId ? { appearance: { ...appearance, animationId: remap.animationId(appearance.animationId) } } : {}),
        ...(actor && anchor?.target.kind === 'part' && remap.partId ? { anchor: { ...anchor,
          target: { ...anchor.target, partId: remap.partId(actor, anchor.target.partId) },
        } } : {}),
      } : undefined;
      return {
        ...layer,
        source: remapShotLayerSourceDefinition(layer.source, remap),
        ...(particleEmitter ? { particleEmitter } : {}),
        ...(layer.compositionOverrides && remap.characterId ? { compositionOverrides: Object.fromEntries(
          Object.entries(layer.compositionOverrides).map(([id, value]) => [id, value.kind === 'actor'
            ? { ...value, characterId: remap.characterId!(value.characterId) } : value])) } : {}),
        ...(parkedRigPerformance ? { parkedRigPerformance } : {}),
        ...(parkedRigBacklog.length ? { parkedRigBacklog } : {}),
        ...(layer.parkedRigParents ? { parkedRigParents: layer.parkedRigParents.map(entry => ({
          ...entry, attachment: { ...entry.attachment, target: remapAttachmentTargetDefinition(
            entry.attachment.target, parentCharacterSourceId(entry.parentId), remap) },
        })) } : {}),
        ...(characterAppearance ? { characterAppearance } : {}),
        ...(characterPartOverrides ? { characterPartOverrides } : {}),
        ...(parentAttachment ? { parentAttachment } : {}),
        ...(parentKeys ? { parentKeys } : {}),
        ...(shotMotion ? { shotMotion } : {}),
      };
    }),
    backgroundLayerId: snapshot.backgroundLayerId,
    ...(snapshot.creativeIntents?.length ? { creativeIntents: snapshot.creativeIntents } : {}),
    audioClips: snapshot.audioClips.map(remapAudio),
    dialogues: (snapshot.dialogues ?? []).map(dialogue => ({
      ...dialogue,
      subtitleStyleId: remap.subtitleStyleId?.(dialogue.subtitleStyleId) ?? dialogue.subtitleStyleId,
      ...(dialogue.characterId ? { characterId: remap.characterId?.(dialogue.characterId) ?? dialogue.characterId } : {}),
      ...(dialogue.voiceProfileId ? { voiceProfileId: remap.voiceProfileId?.(dialogue.voiceProfileId) ?? dialogue.voiceProfileId } : {}),
      ...(dialogue.recordedVoiceProfileHash !== undefined && remap.recordedVoiceProfileHash
        ? { recordedVoiceProfileHash: remap.recordedVoiceProfileHash(dialogue) } : {}),
      ...(dialogue.preparedAudio ? { preparedAudio: { ...dialogue.preparedAudio,
        assetId: remap.assetId?.(dialogue.preparedAudio.assetId) ?? dialogue.preparedAudio.assetId } } : {}),
    })),
    ...(options.recurringRules?.length ? { recurringRules: options.recurringRules.map(rule => {
      const ownerId = layerCharacterSource.get(rule.layerId);
      if (!ownerId) throw new Error(`周期表演规则“${rule.name}”的角色图层不存在。`);
      return {
        ...rule,
        ...(rule.actionId ? { actionId: remap.actionId?.(ownerId, rule.actionId) ?? rule.actionId } : {}),
        ...(rule.expressionId ? { expressionId: remap.expressionId?.(ownerId, rule.expressionId) ?? rule.expressionId } : {}),
        ...(rule.returnExpressionId ? {
          returnExpressionId: remap.expressionId?.(ownerId, rule.returnExpressionId) ?? rule.returnExpressionId,
        } : {}),
      };
    }) } : {}),
    ...(snapshot.dialogueAnchors?.length ? { dialogueAnchors: snapshot.dialogueAnchors } : {}),
    ...(snapshot.timelineMarkers?.length ? { timelineMarkers: snapshot.timelineMarkers } : {}),
    ...(snapshot.effectCues?.length ? { effectCues: snapshot.effectCues } : {}),
    timelineEvents: snapshot.timelineEvents.map(event => remapEvent(event)),
    ...(snapshot.retainedBeyondDuration ? { retainedBeyondDuration: {
      ...snapshot.retainedBeyondDuration,
      timelineEvents: snapshot.retainedBeyondDuration.timelineEvents.map(event => remapEvent(event)),
      audioClips: snapshot.retainedBeyondDuration.audioClips.map(remapAudio),
      motionKeys: snapshot.retainedBeyondDuration.motionKeys.map(entry => ({
        ...entry, target: remapMotionTargetDefinition(entry.target, layerCharacterSource.get(entry.layerId), remap),
      })),
      ...(snapshot.retainedBeyondDuration.parentKeys ? { parentKeys: snapshot.retainedBeyondDuration.parentKeys.map(entry => ({
        ...entry, key: remapParentDefinition(entry.key),
      })) } : {}),
    } } : {}),
    ...(snapshot.camera !== undefined ? { camera: snapshot.camera } : {}),
  };
  const cloned = cloneShotContent(content, options.allocateId, options.onLayerIds, options.instanceId);
  return {
    id: options.allocateId(),
    name: options.name,
    ...cloned,
  };
}

export class ShotService {
  private readonly createId: () => string;
  private readonly now: () => Date;

  constructor(options: ShotServiceOptions = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date());
  }

  create(project: Project, input: CreateShotInput): Project {
    const name = this.validName(project, input.name);
    const durationMs = this.validDuration(input.durationMs);
    const defaultSubtitleStyleId = project.subtitleStyles[0]?.id;
    if (!defaultSubtitleStyleId) {
      throw new ShotServiceError(
        'SHOT_NOT_FOUND',
        '项目缺少默认字幕样式，无法创建镜头。',
      );
    }
    const usedIds = this.projectIds(project);
    const shot: Shot = {
      id: this.nextUniqueId(usedIds),
      name,
      durationMs,
      defaultSubtitleStyleId,
      layers: [],
      backgroundLayerId: null,
      dialogues: [],
      audioClips: [],
      timelineEvents: [],
    };
    return this.replaceShots(project, [...project.shots, shot]);
  }

  duplicate(
    project: Project,
    shotId: string,
    options: DuplicateShotOptions = {},
  ): Project {
    const mode: ShotDuplicateMode = options.mode ?? 'full';
    const includeNonDialogueAudio =
      mode === 'structure-only' && Boolean(options.includeNonDialogueAudio);
    const sourceIndex = this.shotIndex(project, shotId);
    const source = project.shots[sourceIndex]!;
    const usedIds = this.projectIds(project);
    const retained = retainShotContent(source, mode, includeNonDialogueAudio);
    const content = cloneShotContent(
      retained,
      () => this.nextUniqueId(usedIds),
    );
    let sharedSceneLink: Shot['sharedSceneLink'];
    if (options.preserveSharedSceneLink && source.sharedSceneLink) {
      const remappedMemberLayerIds: Record<string, string> = {};
      for (const [memberId, oldLayerId] of Object.entries(source.sharedSceneLink.memberLayerIds)) {
        const oldIdx = retained.layers.findIndex((layer) => layer.id === oldLayerId);
        const clonedLayer = oldIdx >= 0 ? content.layers[oldIdx] : undefined;
        if (clonedLayer) {
          remappedMemberLayerIds[memberId] = clonedLayer.id;
        }
      }
      sharedSceneLink = {
        sharedSceneId: source.sharedSceneLink.sharedSceneId,
        memberLayerIds: remappedMemberLayerIds,
        memberOverrides: structuredClone(source.sharedSceneLink.memberOverrides),
        ...(source.sharedSceneLink.cameraOverridden !== undefined
          ? { cameraOverridden: source.sharedSceneLink.cameraOverridden }
          : {}),
      };
    }
    const duplicate: Shot = {
      id: this.nextUniqueId(usedIds),
      name: this.copyName(project, source.name, mode),
      ...content,
      ...(source.storyboard ? { storyboard: structuredClone(source.storyboard) } : {}),
      ...(source.direction ? { direction: structuredClone(source.direction) } : {}),
      ...(sharedSceneLink ? { sharedSceneLink } : {}),
    };
    const shots = [...project.shots];
    shots.splice(sourceIndex + 1, 0, rebindShotContentCharacterActions(project, duplicate));
    return this.replaceShots(project, shots);
  }

  /**
   * Saves one Shot as a named in-project template. The snapshot follows the
   * structure-only retention policy and carries fresh instance identities, so
   * later edits or removal of the source Shot never affect the template.
   */
  saveShotTemplate(
    project: Project,
    shotId: string,
    input: SaveShotTemplateInput,
  ): Project {
    return this.saveTemplateSource(project, project.shots[this.shotIndex(project, shotId)]!, input);
  }

  saveStagingTemplate(project: Project, shotId: string, name: string, selection: ShotStagingSelection) {
    const source = project.shots[this.shotIndex(project, shotId)]!;
    const { shot, ...omissions } = captureShotStaging(project, source, selection);
    return { project: this.saveTemplateSource(project, shot, { name }),
      staging: { layerCount: shot.layers.length, timeMs: selection.timeMs, ...omissions } };
  }

  private saveTemplateSource(project: Project, source: Shot, input: SaveShotTemplateInput): Project {
    const includeNonDialogueAudio = Boolean(input.includeNonDialogueAudio);
    const usedIds = this.projectIds(project);
    const content = rebindShotContentCharacterActions(project, cloneShotContent(
      retainShotContent(source, 'structure-only', includeNonDialogueAudio),
      () => this.nextUniqueId(usedIds),
    ));
    const timestamp = this.now().toISOString();
    const template = {
      id: this.nextUniqueId(usedIds),
      name: this.validTemplateName(project, input.name),
      createdAt: timestamp,
      updatedAt: timestamp,
      includeNonDialogueAudio,
      snapshot: {
        durationMs: content.durationMs,
        defaultSubtitleStyleId: content.defaultSubtitleStyleId,
        layers: content.layers,
        backgroundLayerId: content.backgroundLayerId,
        audioClips: content.audioClips,
        ...(content.creativeIntents?.length ? { creativeIntents: content.creativeIntents } : {}),
        timelineEvents: content.timelineEvents,
        ...(content.retainedBeyondDuration ? { retainedBeyondDuration: content.retainedBeyondDuration } : {}),
        ...(content.camera !== undefined ? { camera: content.camera } : {}),
      },
    };
    return this.replaceProject(project, {
      shotTemplates: [...(project.shotTemplates ?? []), template],
    });
  }

  /**
   * Creates an independent Shot from a saved template. Every layer, event,
   * audio clip, and camera override receives a new identity; project
   * definitions remain shared by reference.
   */
  createShotFromTemplate(
    project: Project,
    templateId: string,
    input: CreateShotFromTemplateInput = {},
  ): Project {
    const template = this.shotTemplate(project, templateId);
    const usedIds = this.projectIds(project);
    const snapshot = template.snapshot;
    const durationMs =
      input.durationMs === undefined
        ? snapshot.durationMs
        : this.validDuration(input.durationMs);
    const contentEndMs = maximumContentEndMs({
      ...snapshot,
      dialogues: [],
    });
    if (durationMs < contentEndMs) {
      throw new ShotServiceError(
        'SHOT_CONTENT_OUT_OF_RANGE',
        `模板内容延伸到 ${contentEndMs}ms，时长不能缩短到 ${durationMs}ms。`,
      );
    }
    const requestedName = input.name?.trim() ?? '';
    const name =
      requestedName === ''
        ? this.uniqueShotName(
            project,
            `${template.name} 镜头`.slice(0, 200),
          )
        : this.validName(project, requestedName);
    const shot = buildShotFromTemplateSnapshot(snapshot, {
      allocateId: () => this.nextUniqueId(usedIds),
      name,
      durationMs: snapshot.retainedBeyondDuration ? snapshot.durationMs : durationMs,
    });
    const next = this.replaceShots(project, [...project.shots, rebindShotContentCharacterActions(project, shot)]);
    return shot.durationMs === durationMs ? next : resizeShotDurationNonDestructive(next, shot.id, durationMs, this.now).project;
  }

  renameShotTemplate(
    project: Project,
    templateId: string,
    rawName: string,
  ): Project {
    this.shotTemplate(project, templateId);
    const name = this.validTemplateName(project, rawName, templateId);
    return this.replaceProject(project, {
      shotTemplates: (project.shotTemplates ?? []).map((template) =>
        template.id === templateId
          ? { ...template, name, updatedAt: this.now().toISOString() }
          : template,
      ),
    });
  }

  deleteShotTemplate(project: Project, templateId: string): Project {
    this.shotTemplate(project, templateId);
    return this.replaceProject(project, {
      shotTemplates: (project.shotTemplates ?? []).filter(
        (template) => template.id !== templateId,
      ),
    });
  }

  rename(project: Project, shotId: string, rawName: string): Project {
    const index = this.shotIndex(project, shotId);
    const name = this.validName(project, rawName, shotId);
    const shots = [...project.shots];
    shots[index] = { ...shots[index]!, name };
    return this.replaceShots(project, shots);
  }

  setDuration(
    project: Project,
    shotId: string,
    rawDurationMs: number,
    options?: { readonly nonDestructive?: boolean },
  ): Project {
    const index = this.shotIndex(project, shotId);
    const shot = project.shots[index]!;
    const durationMs = this.validDuration(rawDurationMs, shot.projectedCompositionId ? 1 : SHOT_MIN_DURATION_MS);
    if (options?.nonDestructive) {
      return resizeShotDurationNonDestructive(project, shotId, durationMs, this.now).project;
    }
    const contentEndMs = maximumContentEndMs(shot);
    if (durationMs < contentEndMs) {
      throw new ShotServiceError(
        'SHOT_CONTENT_OUT_OF_RANGE',
        `镜头内容延伸到 ${contentEndMs}ms，时长不能缩短到 ${durationMs}ms。`,
      );
    }
    const shots = [...project.shots];
    shots[index] = { ...shot, durationMs };
    return this.replaceShots(project, shots);
  }

  setCameraAutoFraming(
    project: Project,
    shotId: string,
    autoFraming: ShotCameraAutoFraming | undefined,
  ): Project {
    this.shotIndex(project, shotId);
    const updated = setShotCameraAutoFraming(project, shotId, autoFraming);
    if (updated === project) return project;
    return this.replaceShots(project, updated.shots);
  }

  remove(project: Project, shotId: string): Project {
    assertShotEditable(project, shotId);
    if (project.shotSplitReceipts?.some(row => row.leftId === shotId || row.rightId === shotId))
      throw new Error('镜头是可恢复拆分的一段。请先处理该拆分记录。');
    const references = sequencesReferencingShot(project, shotId);
    if (references.length) throw new Error(`镜头仍被下列序列引用：${references.map(row => `${row.name}（${row.occurrenceIds.length} 次）`).join('、')}。请先改绑或移除引用。`);
    const index = this.shotIndex(project, shotId);
    const next = { ...project };
    if (next.shotTakes) {
      next.shotTakes = next.shotTakes.filter(set => set.shotId !== shotId);
      if (!next.shotTakes.length) delete next.shotTakes;
    }
    return this.replaceShots(next, project.shots.filter((_, candidateIndex) => candidateIndex !== index));
  }

  move(project: Project, shotId: string, targetIndex: number): Project {
    const sourceIndex = this.shotIndex(project, shotId);
    if (
      !Number.isInteger(targetIndex) ||
      targetIndex < 0 ||
      targetIndex >= project.shots.length
    ) {
      throw new ShotServiceError(
        'INVALID_SHOT_ORDER',
        `目标顺序 ${targetIndex} 超出镜头列表范围。`,
      );
    }
    if (sourceIndex === targetIndex) return project;
    const shots = [...project.shots];
    const [shot] = shots.splice(sourceIndex, 1);
    shots.splice(targetIndex, 0, shot!);
    return this.replaceShots(project, shots);
  }

  applyCameraMotionPreset(
    project: Project,
    shotId: string,
    input: ApplyCameraMotionPresetInput,
  ): Project {
    this.shotIndex(project, shotId);
    const updated = applyCameraMotionPresetToProject(project, shotId, input, {
      createId: this.createId,
    });
    return this.replaceShots(updated, updated.shots);
  }

  private validName(
    project: Project,
    rawName: string,
    ignoredShotId?: string,
  ): string {
    const name = rawName.trim();
    if (
      project.shots.some(
        (shot) =>
          shot.id !== ignoredShotId &&
          normalizedName(shot.name) === normalizedName(name),
      )
    ) {
      throw new ShotServiceError(
        'DUPLICATE_SHOT_NAME',
        `镜头名称“${name}”已存在，请使用不同名称。`,
      );
    }
    return name;
  }

  private validTemplateName(
    project: Project,
    rawName: string,
    ignoredTemplateId?: string,
  ): string {
    const name = rawName.trim();
    if (
      (project.shotTemplates ?? []).some(
        (template) =>
          template.id !== ignoredTemplateId &&
          normalizedName(template.name) === normalizedName(name),
      )
    ) {
      throw new ShotServiceError(
        'DUPLICATE_SHOT_TEMPLATE_NAME',
        `镜头模板“${name}”已存在，请使用不同名称。`,
      );
    }
    return name;
  }

  private validDuration(rawDurationMs: number, minimumMs: number = SHOT_MIN_DURATION_MS): number {
    if (
      !Number.isFinite(rawDurationMs) ||
      !Number.isInteger(rawDurationMs) ||
      rawDurationMs < minimumMs
    ) {
      throw new ShotServiceError(
        'INVALID_SHOT_DURATION',
        `${minimumMs === SHOT_MIN_DURATION_MS ? '镜头' : '合成'}时长必须是整数且不少于 ${minimumMs}ms。`,
      );
    }
    return rawDurationMs;
  }

  private shotIndex(project: Project, shotId: string): number {
    const index = project.shots.findIndex((shot) => shot.id === shotId);
    if (index < 0) {
      throw new ShotServiceError(
        'SHOT_NOT_FOUND',
        `找不到镜头：${shotId}`,
      );
    }
    return index;
  }

  private shotTemplate(
    project: Project,
    templateId: string,
  ): NonNullable<Project['shotTemplates']>[number] {
    const template = (project.shotTemplates ?? []).find(
      (candidate) => candidate.id === templateId,
    );
    if (!template) {
      throw new ShotServiceError(
        'SHOT_TEMPLATE_NOT_FOUND',
        `找不到镜头模板：${templateId}`,
      );
    }
    return template;
  }

  private copyName(
    project: Project,
    sourceName: string,
    mode: ShotDuplicateMode = 'full',
  ): string {
    const names = new Set(project.shots.map((shot) => normalizedName(shot.name)));
    const base =
      mode === 'structure-only'
        ? `${sourceName} 结构副本`
        : `${sourceName} 副本`;
    if (!names.has(normalizedName(base))) return base;
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
      const candidate = `${base} ${suffix}`;
      if (!names.has(normalizedName(candidate))) return candidate;
    }
    throw new ShotServiceError(
      'DUPLICATE_SHOT_NAME',
      `无法为镜头“${sourceName}”生成唯一副本名称。`,
    );
  }

  private uniqueShotName(project: Project, base: string): string {
    const names = new Set(project.shots.map((shot) => normalizedName(shot.name)));
    if (!names.has(normalizedName(base))) return base;
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
      const candidate = `${base} ${suffix}`;
      if (!names.has(normalizedName(candidate))) return candidate;
    }
    throw new ShotServiceError(
      'DUPLICATE_SHOT_NAME',
      `无法为镜头“${base}”生成唯一名称。`,
    );
  }

  private projectIds(project: Project): Set<string> {
    const ids = new Set<string>([
      project.id,
      ...project.assets.map((asset) => asset.id),
      ...project.characters.flatMap((character) => [
        character.id,
        ...(character.mode === 'adaptive-parts'
          ? [
              ...character.parts.map((part) => part.partId),
              ...(character.expressions ?? []).map((expression) => expression.id),
            ]
          : character.expressions.map((expression) => expression.id)),
      ]),
      ...project.voiceProfiles.map((profile) => profile.id),
      ...project.subtitleStyles.map((style) => style.id),
    ]);
    for (const shot of project.shots) {
      ids.add(shot.id);
      shot.layers.forEach((layer) => ids.add(layer.id));
      shot.audioClips.forEach((clip) => ids.add(clip.id));
      shot.creativeIntents?.forEach(intent => ids.add(intent.id));
      shot.dialogues.forEach((dialogue) => ids.add(dialogue.id));
      shot.dialogueAnchors?.forEach(anchor => ids.add(anchor.id));
      shot.timelineEvents.forEach((event) => ids.add(event.id));
      shot.retainedBeyondDuration?.timelineEvents.forEach(event => ids.add(event.id));
      shot.retainedBeyondDuration?.audioClips.forEach(clip => ids.add(clip.id));
      shot.layers.forEach(layer => parkedRigRecords(layer).forEach(record =>
        [...record.events, ...(record.expressionEvents ?? []), ...(record.skinEvents ?? [])].forEach(event => ids.add(event.id))));

      shot.camera?.overrides?.forEach((override) => ids.add(override.id));
    }
    for (const template of project.shotTemplates ?? []) {
      ids.add(template.id);
      template.snapshot.layers.forEach((layer) => ids.add(layer.id));
      template.snapshot.audioClips.forEach((clip) => ids.add(clip.id));
      template.snapshot.creativeIntents?.forEach(intent => ids.add(intent.id));
      template.snapshot.timelineEvents.forEach((event) => ids.add(event.id));
      template.snapshot.retainedBeyondDuration?.timelineEvents.forEach(event => ids.add(event.id));
      template.snapshot.retainedBeyondDuration?.audioClips.forEach(clip => ids.add(clip.id));
      template.snapshot.layers.forEach(layer => parkedRigRecords(layer).forEach(record =>
        [...record.events, ...(record.expressionEvents ?? []), ...(record.skinEvents ?? [])].forEach(event => ids.add(event.id))));

      template.snapshot.camera?.overrides?.forEach((override) =>
        ids.add(override.id),
      );
    }
    return ids;
  }

  private nextUniqueId(usedIds: Set<string>): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = this.createId();
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
    throw new ShotServiceError(
      'ID_GENERATION_FAILED',
      '生成镜头副本 ID 失败，请重试。',
    );
  }

  private replaceShots(project: Project, shots: Shot[]): Project {
    return this.replaceProject(project, { shots });
  }

  private replaceProject(
    project: Project,
    patch: Partial<Pick<Project, 'shots' | 'shotTemplates'>>,
  ): Project {
    return validateProjectEdit(project, {
      ...project,
      ...patch,
      updatedAt: this.now().toISOString(),
    });
  }
}
