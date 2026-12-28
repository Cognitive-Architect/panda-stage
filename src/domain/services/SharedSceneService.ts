import { readEditBase, validateProjectEdit } from '../editor-project-edit';
import { LAYER_ANCHOR } from '../constants';
import {
  SharedSceneDefinitionSchema,
  SharedSceneMemberSchema,
  type Layer,
  type Project,
  type SharedSceneDefaultCamera,
  type SharedSceneDefinition,
  type SharedSceneMember,
  type SharedSceneMemberRole,
  type SharedSceneOverrideGroup,
  type Shot,
  type ShotSharedSceneLink,
} from '../models';

function roleForLayer(shot: Shot, layer: Layer): SharedSceneMemberRole {
  if (shot.backgroundLayerId === layer.id) return 'background';
  if (layer.source.kind === 'character') return 'character';
  if (layer.source.kind === 'control') return 'control';
  return 'prop';
}

function layerHasIndependentWork(shot: Shot, layer: Layer, link: ShotSharedSceneLink, memberId: string): boolean {
  if (layer.shotMotion && layer.shotMotion.tracks.length > 0) return true;
  if (layer.parentKeys && layer.parentKeys.length > 0) return true;
  if (layer.depthKeys && layer.depthKeys.length > 0) return true;
  if (layer.characterAppearance) return true;
  if (layer.characterPartOverrides && Object.keys(layer.characterPartOverrides).length > 0) return true;
  if (layer.parkedRigPerformance || (layer.parkedRigBacklog?.length ?? 0) > 0) return true;
  if (layer.creativeActionBindings && layer.creativeActionBindings.length > 0) return true;
  if (layer.controllerValues && Object.keys(layer.controllerValues).length > 0) return true;
  if (layer.controllerTracks && layer.controllerTracks.length > 0) return true;
  if (layer.controllerUnboundRanges?.length) return true;
  if (shot.timelineEvents.some((event) => event.layerId === layer.id)) return true;
  if (shot.dialogues.some((dialogue) => dialogue.speakerLayerId === layer.id)) return true;
  // Another layer in the shot depends on this layer as its parent (and is not just another clean shared member)
  const mappedLayerIds = new Set(Object.values(link.memberLayerIds));
  if (
    shot.layers.some(
      (candidate) =>
        candidate.id !== layer.id &&
        candidate.parentLayerId === layer.id &&
        !mappedLayerIds.has(candidate.id),
    )
  ) {
    return true;
  }
  if (shot.layers.some(candidate => candidate.parentKeys?.some(key => key.parentLayerId === layer.id))) return true;
  const retained = shot.retainedBeyondDuration;
  if (retained && (retained.timelineEvents.some(event => event.layerId === layer.id) ||
    [...retained.motionKeys, ...(retained.depthKeys ?? []), ...(retained.parentKeys ?? []), ...(retained.controllerKeys ?? [])]
      .some(entry => entry.layerId === layer.id) ||
    retained.parentKeys?.some(entry => entry.key.parentLayerId === layer.id))) return true;
  const overrides = link.memberOverrides[memberId] ?? [];
  if (overrides.length > 0) return true;
  return false;
}

function buildLayerFromSharedMember(
  member: SharedSceneMember,
  localLayerId: string,
  memberLayerIds: Readonly<Record<string, string>>,
): Layer {
  const parentLayerId = member.parentMemberId ? memberLayerIds[member.parentMemberId] : undefined;
  return {
    id: localLayerId,
    name: member.name,
    source: structuredClone(member.source),
    anchor: LAYER_ANCHOR,
    x: member.x,
    y: member.y,
    scaleX: member.scaleX,
    scaleY: member.scaleY,
    rotationDeg: member.rotationDeg,
    opacity: member.opacity,
    visible: member.visible,
    zIndex: member.zIndex,
    locked: false,
    flipX: member.flipX,
    ...(member.depth !== undefined ? { depth: member.depth } : {}),
    ...(member.cameraSpace !== undefined ? { cameraSpace: member.cameraSpace } : {}),
    ...(member.contactMarks ? { contactMarks: structuredClone(member.contactMarks) } : {}),
    ...(member.visualEffects ? { visualEffects: structuredClone(member.visualEffects) } : {}),
    ...(parentLayerId ? { parentLayerId } : {}),
  };
}

/**
 * Single deterministic derivation: materializes all NON-overridden property groups
 * from `sharedScene` into the linked `shot`'s existing Layer shapes, preserving
 * every local layerId, lock state, animation, timeline event, dialogue, and override.
 * Note (Q42): `layer.locked` does NOT stop inheritance from the SharedScene.
 */
export function materializeSharedSceneIntoShot(
  shot: Shot,
  sharedScene: SharedSceneDefinition,
): Shot {
  const link = shot.sharedSceneLink;
  if (!link || link.sharedSceneId !== sharedScene.id) return shot;

  const memberById = new Map(sharedScene.members.map((member) => [member.memberId, member]));
  const localToMemberId = new Map<string, string>();
  for (const [memberId, layerId] of Object.entries(link.memberLayerIds)) {
    localToMemberId.set(layerId, memberId);
  }

  let changed = false;
  const nextLayers = shot.layers.map((layer) => {
    const memberId = localToMemberId.get(layer.id);
    if (!memberId) return layer;
    const member = memberById.get(memberId);
    if (!member) return layer;

    const overrides = new Set<SharedSceneOverrideGroup>(link.memberOverrides[memberId] ?? []);
    let nextLayer: Layer = layer;

    if (!overrides.has('transform')) {
      nextLayer = {
        ...nextLayer,
        x: member.x,
        y: member.y,
        scaleX: member.scaleX,
        scaleY: member.scaleY,
        rotationDeg: member.rotationDeg,
        flipX: member.flipX,
      };
    }

    if (!overrides.has('appearance')) {
      nextLayer = {
        ...nextLayer,
        opacity: member.opacity,
        visible: member.visible,
      };
      if (member.visualEffects) {
        nextLayer = { ...nextLayer, visualEffects: structuredClone(member.visualEffects) };
      } else if (nextLayer.visualEffects !== undefined) {
        const copy = { ...nextLayer };
        delete copy.visualEffects;
        nextLayer = copy;
      }
    }

    if (!overrides.has('layout')) {
      nextLayer = { ...nextLayer, zIndex: member.zIndex };
      if (member.depth !== undefined) {
        nextLayer = { ...nextLayer, depth: member.depth };
      } else if (nextLayer.depth !== undefined) {
        const copy = { ...nextLayer };
        delete copy.depth;
        nextLayer = copy;
      }
      if (member.cameraSpace !== undefined) {
        nextLayer = { ...nextLayer, cameraSpace: member.cameraSpace };
      } else if (nextLayer.cameraSpace !== undefined) {
        const copy = { ...nextLayer };
        delete copy.cameraSpace;
        nextLayer = copy;
      }
    }

    if (!overrides.has('source')) {
      nextLayer = {
        ...nextLayer,
        source: structuredClone(member.source),
      };
    }

    if (!overrides.has('contacts') && JSON.stringify(nextLayer.contactMarks) !== JSON.stringify(member.contactMarks)) {
      nextLayer = { ...nextLayer, contactMarks: member.contactMarks && structuredClone(member.contactMarks) };
    }

    if (!overrides.has('hierarchy')) {
      const mappedParentId = member.parentMemberId
        ? link.memberLayerIds[member.parentMemberId]
        : undefined;
      if (mappedParentId && mappedParentId !== nextLayer.id) {
        nextLayer = { ...nextLayer, parentLayerId: mappedParentId };
      } else if (nextLayer.parentLayerId !== undefined) {
        const copy = { ...nextLayer };
        delete copy.parentLayerId;
        nextLayer = copy;
      }
    }

    if (nextLayer !== layer) changed = true;
    return nextLayer;
  });

  // R003 (Q36/Q38): Distinguish inherited 0ms initial camera key from local camera
  // refinement. While `!link.cameraOverridden`, shots with no local multi-key animation
  // (0 keys or single 0ms initial key, no local overrides) continue inheriting updates
  // to `sharedScene.defaultCamera` cleanly!
  let nextCamera = shot.camera;
  const hasLocalCameraAnimation =
    Boolean(shot.camera) &&
    ((shot.camera!.keys.length > 1) ||
      (shot.camera!.keys.length === 1 && shot.camera!.keys[0]!.timeMs !== 0) ||
      Boolean(shot.camera!.overrides?.length));
  if (sharedScene.defaultCamera && !link.cameraOverridden && !hasLocalCameraAnimation) {
    const cam = sharedScene.defaultCamera;
    const existing0 = shot.camera?.keys[0];
    const cameraDiffers =
      !shot.camera ||
      shot.camera.mode !== cam.mode ||
      !existing0 ||
      existing0.timeMs !== 0 ||
      existing0.centerX !== cam.centerX ||
      existing0.centerY !== cam.centerY ||
      existing0.zoom !== cam.zoom ||
      existing0.rotationDeg !== cam.rotationDeg;
    if (cameraDiffers) {
      nextCamera = {
        mode: cam.mode,
        keys: [
          {
            timeMs: 0,
            centerX: cam.centerX,
            centerY: cam.centerY,
            zoom: cam.zoom,
            rotationDeg: cam.rotationDeg,
            interpolationToNext: existing0?.interpolationToNext ?? 'linear',
          },
        ],
      };
      changed = true;
    }
  }

  return changed ? { ...shot, layers: nextLayers, ...(nextCamera ? { camera: nextCamera } : {}) } : shot;
}

/**
 * R003 (Q36/Q38): Explicitly updates a SharedScene's default camera and propagates
 * to all linked shots whose `cameraOverridden` is false and which have no local
 * camera keyframe animation.
 */
export function updateSharedSceneDefaultCamera(
  rawProject: Project,
  sharedSceneId: string,
  defaultCamera: SharedSceneDefaultCamera | null,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly affectedShotIds: readonly string[] } {
  const project = readEditBase(rawProject);
  const scene = (project.sharedScenes ?? []).find((candidate) => candidate.id === sharedSceneId);
  if (!scene) throw new Error('共享布景不存在。');

  const timestamp = now().toISOString();
  const nextSceneBase: SharedSceneDefinition = {
    ...scene,
    updatedAt: timestamp,
  };
  if (defaultCamera) {
    nextSceneBase.defaultCamera = defaultCamera;
  } else {
    delete nextSceneBase.defaultCamera;
  }
  const updatedScene = SharedSceneDefinitionSchema.parse(nextSceneBase);

  const affectedShotIds: string[] = [];
  const nextShots = project.shots.map((shot) => {
    if (shot.sharedSceneLink?.sharedSceneId !== sharedSceneId) return shot;
    const materialized = materializeSharedSceneIntoShot(shot, updatedScene);
    if (materialized !== shot) affectedShotIds.push(shot.id);
    return materialized;
  });

  return {
    project: validateProjectEdit(project, {
      ...project,
      sharedScenes: (project.sharedScenes ?? []).map((candidate) =>
        candidate.id === sharedSceneId ? updatedScene : candidate,
      ),
      shots: nextShots,
      updatedAt: timestamp,
    }),
    affectedShotIds,
  };
}

/**
 * R003 (Q39): Clears local camera override on a linked Shot and immediately
 * restores inherited SharedScene default camera values (Pull).
 */
export function restoreSharedSceneCameraInheritance(
  rawProject: Project,
  shotId: string,
  now: () => Date = () => new Date(),
): Project {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot?.sharedSceneLink) throw new Error('该镜头未关联共享布景。');
  const sharedScene = (project.sharedScenes ?? []).find(
    (scene) => scene.id === shot.sharedSceneLink!.sharedSceneId,
  );
  if (!sharedScene) throw new Error('关联的共享布景不存在。');

  const resetShot: Shot = {
    ...shot,
    sharedSceneLink: {
      ...shot.sharedSceneLink,
      cameraOverridden: false,
    },
  };
  delete resetShot.camera;
  const materialized = materializeSharedSceneIntoShot(resetShot, sharedScene);
  return validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((candidate) => (candidate.id === shot.id ? materialized : candidate)),
    updatedAt: now().toISOString(),
  });
}

function diffLayerSharedOverrideGroups(prevLayer: Layer, nextLayer: Layer): SharedSceneOverrideGroup[] {
  const groups: SharedSceneOverrideGroup[] = [];
  if (
    prevLayer.x !== nextLayer.x ||
    prevLayer.y !== nextLayer.y ||
    prevLayer.scaleX !== nextLayer.scaleX ||
    prevLayer.scaleY !== nextLayer.scaleY ||
    prevLayer.rotationDeg !== nextLayer.rotationDeg ||
    prevLayer.flipX !== nextLayer.flipX
  ) {
    groups.push('transform');
  }
  if (
    prevLayer.opacity !== nextLayer.opacity ||
    prevLayer.visible !== nextLayer.visible ||
    JSON.stringify(prevLayer.visualEffects ?? null) !==
      JSON.stringify(nextLayer.visualEffects ?? null)
  ) {
    groups.push('appearance');
  }
  if (
    prevLayer.zIndex !== nextLayer.zIndex ||
    prevLayer.depth !== nextLayer.depth ||
    prevLayer.cameraSpace !== nextLayer.cameraSpace
  ) {
    groups.push('layout');
  }
  if (JSON.stringify(prevLayer.source) !== JSON.stringify(nextLayer.source)) {
    groups.push('source');
  }
  if (prevLayer.parentLayerId !== nextLayer.parentLayerId) {
    groups.push('hierarchy');
  }
  if (JSON.stringify(prevLayer.contactMarks) !== JSON.stringify(nextLayer.contactMarks)) {
    groups.push('contacts');
  }
  return groups;
}

/**
 * R003 (§7 ADR): Unified automatic local-override reconciliation for ordinary edits.
 * Whenever an ordinary edit (canvas drag, inspector, parenting, source swap, layout,
 * camera key/edit) modifies a linked Shot without explicitly mutating `sharedScenes`
 * or that Shot's `sharedSceneLink`, automatically records the exact changed
 * `memberOverrides` groups and/or `cameraOverridden = true` inside the SAME transaction.
 * Explicit SharedScene propagation / Pull / Push / Undo / Redo are never falsely marked!
 */
export function reconcileSharedSceneLocalOverrides(
  prevProject: Project,
  nextProject: Project,
): Project {
  if (!prevProject.sharedScenes?.length || !nextProject.sharedScenes?.length) {
    return nextProject;
  }
  // If sharedScenes definitions themselves were edited in this commit (explicit shared
  // propagation, Push, add/remove member, shared camera update), do NOT mark local overrides.
  if (
    prevProject.sharedScenes !== nextProject.sharedScenes &&
    JSON.stringify(prevProject.sharedScenes) !== JSON.stringify(nextProject.sharedScenes)
  ) {
    return nextProject;
  }

  const prevShotsById = new Map(prevProject.shots.map((s) => [s.id, s]));
  let anyChanged = false;

  const nextShots = nextProject.shots.map((nextShot) => {
    const link = nextShot.sharedSceneLink;
    if (!link) return nextShot;
    const prevShot = prevShotsById.get(nextShot.id);
    if (prevShot === nextShot || !prevShot?.sharedSceneLink) return nextShot;
    // If this shot's sharedSceneLink was explicitly mutated (Pull, Link, Detach, explicit record), skip.
    if (
      prevShot.sharedSceneLink !== link &&
      JSON.stringify(prevShot.sharedSceneLink) !== JSON.stringify(link)
    ) {
      return nextShot;
    }

    const prevLayersById = new Map(prevShot.layers.map((l) => [l.id, l]));
    const nextLayersById = new Map(nextShot.layers.map((l) => [l.id, l]));

    let linkChanged = false;
    let nextMemberLayerIds = link.memberLayerIds;
    let nextMemberOverrides = link.memberOverrides;
    let nextCameraOverridden = link.cameraOverridden;

    for (const [memberId, layerId] of Object.entries(link.memberLayerIds)) {
      const prevLayer = prevLayersById.get(layerId);
      const nextLayer = nextLayersById.get(layerId);
      if (prevLayer && !nextLayer) {
        // Local layer deleted: cleanly remove stale member mapping
        if (nextMemberLayerIds === link.memberLayerIds) {
          nextMemberLayerIds = { ...link.memberLayerIds };
        }
        delete (nextMemberLayerIds as Record<string, string>)[memberId];
        if (nextMemberOverrides === link.memberOverrides) {
          nextMemberOverrides = { ...link.memberOverrides };
        }
        delete (nextMemberOverrides as Record<string, SharedSceneOverrideGroup[]>)[memberId];
        linkChanged = true;
        continue;
      }
      if (!prevLayer || !nextLayer || prevLayer === nextLayer) continue;
      const changedGroups = diffLayerSharedOverrideGroups(prevLayer, nextLayer);
      if (changedGroups.length === 0) continue;
      const existing = new Set<SharedSceneOverrideGroup>(nextMemberOverrides[memberId] ?? []);
      let added = false;
      for (const group of changedGroups) {
        if (!existing.has(group)) {
          existing.add(group);
          added = true;
        }
      }
      if (added) {
        if (nextMemberOverrides === link.memberOverrides) {
          nextMemberOverrides = { ...link.memberOverrides };
        }
        (nextMemberOverrides as Record<string, SharedSceneOverrideGroup[]>)[memberId] = [...existing];
        linkChanged = true;
      }
    }

    if (
      !nextCameraOverridden &&
      prevShot.camera !== nextShot.camera &&
      JSON.stringify(prevShot.camera ?? null) !== JSON.stringify(nextShot.camera ?? null)
    ) {
      nextCameraOverridden = true;
      linkChanged = true;
    }

    if (!linkChanged) return nextShot;
    anyChanged = true;
    return {
      ...nextShot,
      sharedSceneLink: {
        ...link,
        memberLayerIds: nextMemberLayerIds,
        memberOverrides: nextMemberOverrides,
        cameraOverridden: nextCameraOverridden,
      },
    };
  });

  return anyChanged ? { ...nextProject, shots: nextShots } : nextProject;
}

export interface ExtractSharedSceneOptions {
  readonly name: string;
  readonly layerIds: readonly string[];
  readonly includeDefaultCamera?: boolean;
  readonly linkSourceShot?: boolean;
}

export interface ExtractSharedSceneResult {
  readonly project: Project;
  readonly sharedScene: SharedSceneDefinition;
}

/**
 * Q35/Q36/U07: Extracts explicitly chosen layers (and optional default camera) from an
 * existing Shot into a new in-project SharedSceneDefinition.
 */
export function extractSharedSceneFromShot(
  rawProject: Project,
  shotId: string,
  options: ExtractSharedSceneOptions,
  now: () => Date = () => new Date(),
): ExtractSharedSceneResult {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) throw new Error('源镜头不存在，无法提取共享布景。');

  const uniqueLayerIds = [...new Set(options.layerIds)];
  const selectedLayers = uniqueLayerIds
    .map((id) => shot.layers.find((layer) => layer.id === id))
    .filter((layer): layer is Layer => layer !== undefined);

  if (selectedLayers.length === 0) {
    throw new Error('请至少选择一个图层来创建共享布景。');
  }

  const localToMemberId = new Map<string, string>();
  for (const layer of selectedLayers) {
    localToMemberId.set(layer.id, crypto.randomUUID());
  }

  const members: SharedSceneMember[] = selectedLayers.map((layer) => {
    const memberId = localToMemberId.get(layer.id)!;
    const parentMemberId = layer.parentLayerId
      ? localToMemberId.get(layer.parentLayerId)
      : undefined;
    return SharedSceneMemberSchema.parse({
      memberId,
      name: layer.name,
      role: roleForLayer(shot, layer),
      source: structuredClone(layer.source),
      x: layer.x,
      y: layer.y,
      scaleX: layer.scaleX,
      scaleY: layer.scaleY,
      rotationDeg: layer.rotationDeg,
      flipX: layer.flipX,
      opacity: layer.opacity,
      visible: layer.visible,
      zIndex: layer.zIndex,
      ...(layer.depth !== undefined ? { depth: layer.depth } : {}),
      ...(layer.cameraSpace !== undefined ? { cameraSpace: layer.cameraSpace } : {}),
      ...(layer.contactMarks ? { contactMarks: structuredClone(layer.contactMarks) } : {}),
      ...(layer.visualEffects ? { visualEffects: structuredClone(layer.visualEffects) } : {}),
      ...(parentMemberId ? { parentMemberId } : {}),
    });
  });

  let defaultCamera: SharedSceneDefaultCamera | undefined;
  if (options.includeDefaultCamera && shot.camera && shot.camera.keys.length > 0) {
    const baseKey = shot.camera.keys[0]!;
    defaultCamera = {
      mode: shot.camera.mode,
      centerX: baseKey.centerX,
      centerY: baseKey.centerY,
      zoom: baseKey.zoom,
      rotationDeg: baseKey.rotationDeg,
    };
  }

  const timestamp = now().toISOString();
  const sharedScene = SharedSceneDefinitionSchema.parse({
    id: crypto.randomUUID(),
    name: options.name,
    createdAt: timestamp,
    updatedAt: timestamp,
    members,
    ...(defaultCamera ? { defaultCamera } : {}),
  });

  const linkSource = options.linkSourceShot ?? true;
  const nextShots = project.shots.map((candidate) => {
    if (!linkSource || candidate.id !== shot.id) return candidate;
    const memberLayerIds: Record<string, string> = {};
    for (const [localLayerId, memberId] of localToMemberId.entries()) {
      memberLayerIds[memberId] = localLayerId;
    }
    return {
      ...candidate,
      sharedSceneLink: {
        sharedSceneId: sharedScene.id,
        memberLayerIds,
        memberOverrides: {},
      },
    };
  });

  const nextProject = validateProjectEdit(project, {
    ...project,
    sharedScenes: [...(project.sharedScenes ?? []), sharedScene],
    shots: nextShots,
    updatedAt: timestamp,
  });

  return { project: nextProject, sharedScene };
}

export interface CreateShotFromSharedSceneOptions {
  readonly name: string;
  readonly durationMs?: number;
  readonly defaultSubtitleStyleId?: string;
}

/**
 * Q36/U07: Creates a new linked Shot from a SharedSceneDefinition with fresh
 * independent layerIds mapped 1-to-1 to shared memberIds.
 */
export function createShotFromSharedScene(
  rawProject: Project,
  sharedSceneId: string,
  options: CreateShotFromSharedSceneOptions,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly shot: Shot } {
  const project = readEditBase(rawProject);
  const sharedScene = (project.sharedScenes ?? []).find((scene) => scene.id === sharedSceneId);
  if (!sharedScene) throw new Error('指定的共享布景不存在。');

  const memberLayerIds: Record<string, string> = {};
  for (const member of sharedScene.members) {
    memberLayerIds[member.memberId] = crypto.randomUUID();
  }

  let backgroundLayerId: string | null = null;
  const layers: Layer[] = sharedScene.members.map((member) => {
    const localLayerId = memberLayerIds[member.memberId]!;
    if (member.role === 'background') {
      backgroundLayerId = localLayerId;
    }
    return buildLayerFromSharedMember(member, localLayerId, memberLayerIds);
  });

  const defaultSubtitleStyleId =
    options.defaultSubtitleStyleId ?? project.subtitleStyles[0]!.id;
  const durationMs =
    options.durationMs ?? project.projectDefaults?.shotDurationMs ?? 4000;

  const newShot: Shot = materializeSharedSceneIntoShot(
    {
      id: crypto.randomUUID(),
      name: options.name,
      durationMs,
      defaultSubtitleStyleId,
      dialogues: [],
      audioClips: [],
      timelineEvents: [],
      layers,
      backgroundLayerId,
      sharedSceneLink: {
        sharedSceneId: sharedScene.id,
        memberLayerIds,
        memberOverrides: {},
      },
    },
    sharedScene,
  );

  const nextProject = validateProjectEdit(project, {
    ...project,
    shots: [...project.shots, newShot],
    updatedAt: now().toISOString(),
  });

  return {
    project: nextProject,
    shot: nextProject.shots.find((candidate) => candidate.id === newShot.id)!,
  };
}

/**
 * Q36/U07: Links an existing Shot to a SharedSceneDefinition via EXPLICIT
 * `memberId -> localLayerId` mapping (never merges by similar display name).
 * Unmapped shared members are materialized as fresh layers; an existing local
 * background is preserved as a local background override rather than creating a second background.
 */
export function linkExistingShotToSharedScene(
  rawProject: Project,
  shotId: string,
  sharedSceneId: string,
  explicitMemberMapping: Readonly<Record<string, string>> = {},
  now: () => Date = () => new Date(),
): Project {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const sharedScene = (project.sharedScenes ?? []).find((scene) => scene.id === sharedSceneId);
  if (!shot || !sharedScene) throw new Error('镜头或共享布景不存在。');

  const existingLayerIds = new Set(shot.layers.map((layer) => layer.id));
  const memberLayerIds: Record<string, string> = {};
  const memberOverrides: Record<string, SharedSceneOverrideGroup[]> = {};
  const usedLocalIds = new Set<string>();

  if (Object.keys(explicitMemberMapping).some(id => !sharedScene.members.some(member => member.memberId === id))) {
    throw new Error('共享布景中没有指定的成员。');
  }

  for (const member of sharedScene.members) {
    const mapped = explicitMemberMapping[member.memberId];
    if (mapped) {
      if (!existingLayerIds.has(mapped)) {
        throw new Error(`映射的本地图层 ${mapped} 不存在于镜头中。`);
      }
      if ((member.role === 'background') !== (mapped === shot.backgroundLayerId)) {
        throw new Error('背景成员只能映射到已有背景图层。');
      }
      if (usedLocalIds.has(mapped)) {
        throw new Error('多个共享成员不能映射到同一个本地图层。');
      }
      memberLayerIds[member.memberId] = mapped;
      usedLocalIds.add(mapped);
    }
  }

  const nextLayers = [...shot.layers];
  let nextBackgroundLayerId = shot.backgroundLayerId;

  for (const member of sharedScene.members) {
    if (memberLayerIds[member.memberId]) continue;

    // Respect single-background contract: if shot already has a background layer,
    // link to it and mark 'source'/'transform' as locally overridden so local background is not clobbered!
    if (member.role === 'background' && nextBackgroundLayerId && !usedLocalIds.has(nextBackgroundLayerId)) {
      memberLayerIds[member.memberId] = nextBackgroundLayerId;
      usedLocalIds.add(nextBackgroundLayerId);
      memberOverrides[member.memberId] = ['source', 'transform', 'appearance'];
      continue;
    }

    const newLayerId = crypto.randomUUID();
    memberLayerIds[member.memberId] = newLayerId;
    usedLocalIds.add(newLayerId);
    nextLayers.push(buildLayerFromSharedMember(member, newLayerId, memberLayerIds));
    if (member.role === 'background' && !nextBackgroundLayerId) {
      nextBackgroundLayerId = newLayerId;
    }
  }

  for (const member of sharedScene.members) {
    if (!explicitMemberMapping[member.memberId]) continue;
    const actual = shot.layers.find(layer => layer.id === memberLayerIds[member.memberId])!;
    const inherited = buildLayerFromSharedMember(member, actual.id, memberLayerIds);
    const groups = diffLayerSharedOverrideGroups(inherited, actual);
    if (groups.length) memberOverrides[member.memberId] = groups;
  }
  const existingCamera = shot.camera;
  const sharedCamera = sharedScene.defaultCamera;
  const cameraKey = existingCamera?.keys[0];
  const cameraOverridden = Boolean(existingCamera && sharedCamera && (
    existingCamera.keys.length > 1 || existingCamera.overrides?.length ||
    existingCamera.mode !== sharedCamera.mode || (cameraKey && (
      cameraKey.timeMs !== 0 || cameraKey.centerX !== sharedCamera.centerX ||
      cameraKey.centerY !== sharedCamera.centerY || cameraKey.zoom !== sharedCamera.zoom ||
      cameraKey.rotationDeg !== sharedCamera.rotationDeg
    ))
  ));

  const linkedShot = materializeSharedSceneIntoShot(
    {
      ...shot,
      layers: nextLayers,
      backgroundLayerId: nextBackgroundLayerId,
      sharedSceneLink: {
        sharedSceneId: sharedScene.id,
        memberLayerIds,
        memberOverrides,
        ...(cameraOverridden ? { cameraOverridden: true } : {}),
      },
    },
    sharedScene,
  );

  return validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((candidate) => (candidate.id === shot.id ? linkedShot : candidate)),
    updatedAt: now().toISOString(),
  });
}

export type SharedSceneMemberPatch = Partial<
  Omit<SharedSceneMember, 'memberId' | 'role'>
>;

/**
 * Q37/Q38/Q42/U08: Explicit shared-context edit on a SharedScene member.
 * Updates the definition and propagates non-overridden groups to ALL linked shots
 * (including locked layers per Q42) in ONE Project commit.
 */
export function updateSharedSceneMember(
  rawProject: Project,
  sharedSceneId: string,
  memberId: string,
  patch: SharedSceneMemberPatch,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly affectedShotIds: readonly string[] } {
  const project = readEditBase(rawProject);
  const scene = (project.sharedScenes ?? []).find((candidate) => candidate.id === sharedSceneId);
  if (!scene) throw new Error('共享布景不存在。');
  const existingMember = scene.members.find((candidate) => candidate.memberId === memberId);
  if (!existingMember) throw new Error('共享布景成员不存在。');

  const updatedMember = SharedSceneMemberSchema.parse({
    ...existingMember,
    ...patch,
    memberId: existingMember.memberId,
    role: existingMember.role,
  });

  const timestamp = now().toISOString();
  const updatedScene = SharedSceneDefinitionSchema.parse({
    ...scene,
    members: scene.members.map((candidate) =>
      candidate.memberId === memberId ? updatedMember : candidate,
    ),
    updatedAt: timestamp,
  });

  const affectedShotIds: string[] = [];
  const nextShots = project.shots.map((shot) => {
    if (shot.sharedSceneLink?.sharedSceneId !== sharedSceneId) return shot;
    const materialized = materializeSharedSceneIntoShot(shot, updatedScene);
    if (materialized !== shot) affectedShotIds.push(shot.id);
    return materialized;
  });

  const nextProject = validateProjectEdit(project, {
    ...project,
    sharedScenes: (project.sharedScenes ?? []).map((candidate) =>
      candidate.id === sharedSceneId ? updatedScene : candidate,
    ),
    shots: nextShots,
    updatedAt: timestamp,
  });

  return { project: nextProject, affectedShotIds };
}

/**
 * Q41: Adds a new member to a SharedScene and materializes a fresh independent
 * local layerId into every linked shot (respecting single background contract).
 */
export function addSharedSceneMember(
  rawProject: Project,
  sharedSceneId: string,
  rawMember: SharedSceneMember,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly addedLayerIdsByShot: Readonly<Record<string, string>> } {
  const project = readEditBase(rawProject);
  const scene = (project.sharedScenes ?? []).find((candidate) => candidate.id === sharedSceneId);
  if (!scene) throw new Error('共享布景不存在。');

  const member = SharedSceneMemberSchema.parse(rawMember);
  const timestamp = now().toISOString();
  const updatedScene = SharedSceneDefinitionSchema.parse({
    ...scene,
    members: [...scene.members, member],
    updatedAt: timestamp,
  });

  const addedLayerIdsByShot: Record<string, string> = {};
  const nextShots = project.shots.map((shot) => {
    const link = shot.sharedSceneLink;
    if (!link || link.sharedSceneId !== sharedSceneId) return shot;

    // Single background guard
    if (member.role === 'background' && shot.backgroundLayerId) {
      const nextLink: ShotSharedSceneLink = {
        ...link,
        memberLayerIds: { ...link.memberLayerIds, [member.memberId]: shot.backgroundLayerId },
        memberOverrides: {
          ...link.memberOverrides,
          [member.memberId]: ['source', 'transform', 'appearance'],
        },
      };
      return { ...shot, sharedSceneLink: nextLink };
    }

    const newLayerId = crypto.randomUUID();
    addedLayerIdsByShot[shot.id] = newLayerId;
    const nextMemberLayerIds = { ...link.memberLayerIds, [member.memberId]: newLayerId };
    const newLayer = buildLayerFromSharedMember(member, newLayerId, nextMemberLayerIds);
    return {
      ...shot,
      layers: [...shot.layers, newLayer],
      backgroundLayerId: member.role === 'background' ? newLayerId : shot.backgroundLayerId,
      sharedSceneLink: {
        ...link,
        memberLayerIds: nextMemberLayerIds,
      },
    };
  });

  return {
    project: validateProjectEdit(project, {
      ...project,
      sharedScenes: (project.sharedScenes ?? []).map((candidate) =>
        candidate.id === sharedSceneId ? updatedScene : candidate,
      ),
      shots: nextShots,
      updatedAt: timestamp,
    }),
    addedLayerIdsByShot,
  };
}

export interface RemoveSharedSceneMemberResult {
  readonly project: Project;
  readonly removedLayerIdsByShot: Readonly<Record<string, string>>;
  /** Layers that had independent animations, dialogues, overrides, or children — preserved as independent layers! */
  readonly preservedIndependentLayersByShot: Readonly<Record<string, string>>;
}

/**
 * Q41: Removes a member from a SharedScene. Clean inherited instances are removed;
 * instances with independent animations, dialogues, overrides, or child references are
 * safely converted into independent local layers instead of silently losing creative work!
 */
export function removeSharedSceneMember(
  rawProject: Project,
  sharedSceneId: string,
  memberId: string,
  now: () => Date = () => new Date(),
): RemoveSharedSceneMemberResult {
  const project = readEditBase(rawProject);
  const scene = (project.sharedScenes ?? []).find((candidate) => candidate.id === sharedSceneId);
  if (!scene) throw new Error('共享布景不存在。');
  if (!scene.members.some((candidate) => candidate.memberId === memberId)) {
    throw new Error('共享布景成员不存在。');
  }

  const timestamp = now().toISOString();
  const updatedScene = SharedSceneDefinitionSchema.parse({
    ...scene,
    members: scene.members
      .filter((candidate) => candidate.memberId !== memberId)
      .map((candidate) => {
        if (candidate.parentMemberId !== memberId) return candidate;
        const copy = { ...candidate };
        delete copy.parentMemberId;
        return copy;
      }),
    updatedAt: timestamp,
  });

  const removedLayerIdsByShot: Record<string, string> = {};
  const preservedIndependentLayersByShot: Record<string, string> = {};

  const nextShots = project.shots.map((shot) => {
    const link = shot.sharedSceneLink;
    if (!link || link.sharedSceneId !== sharedSceneId) return shot;
    const localLayerId = link.memberLayerIds[memberId];
    const nextMemberLayerIds = { ...link.memberLayerIds };
    delete nextMemberLayerIds[memberId];
    const nextMemberOverrides = { ...link.memberOverrides };
    delete nextMemberOverrides[memberId];

    if (!localLayerId) {
      return {
        ...shot,
        sharedSceneLink: {
          ...link,
          memberLayerIds: nextMemberLayerIds,
          memberOverrides: nextMemberOverrides,
        },
      };
    }

    const localLayer = shot.layers.find((layer) => layer.id === localLayerId);
    const mustPreserve =
      !localLayer ||
      shot.backgroundLayerId === localLayerId ||
      layerHasIndependentWork(shot, localLayer, link, memberId);

    if (mustPreserve) {
      preservedIndependentLayersByShot[shot.id] = localLayerId;
      return {
        ...shot,
        sharedSceneLink: {
          ...link,
          memberLayerIds: nextMemberLayerIds,
          memberOverrides: nextMemberOverrides,
        },
      };
    }

    removedLayerIdsByShot[shot.id] = localLayerId;
    const nextLayers = shot.layers
      .filter((layer) => layer.id !== localLayerId)
      .map((layer) => {
        if (layer.parentLayerId !== localLayerId) return layer;
        const copy = { ...layer };
        delete copy.parentLayerId;
        return copy;
      });

    return {
      ...shot,
      layers: nextLayers,
      sharedSceneLink: {
        ...link,
        memberLayerIds: nextMemberLayerIds,
        memberOverrides: nextMemberOverrides,
      },
    };
  });

  return {
    project: validateProjectEdit(project, {
      ...project,
      sharedScenes: (project.sharedScenes ?? []).map((candidate) =>
        candidate.id === sharedSceneId ? updatedScene : candidate,
      ),
      shots: nextShots,
      updatedAt: timestamp,
    }),
    removedLayerIdsByShot,
    preservedIndependentLayersByShot,
  };
}

/**
 * Q37/Q38: Records local override group(s) on a linked Shot instance so ordinary
 * local edits stay local and are not overwritten by future shared scene updates.
 */
export function recordLocalOverrideOnLinkedShot(
  rawProject: Project,
  shotId: string,
  layerId: string,
  groups: readonly SharedSceneOverrideGroup[],
  now: () => Date = () => new Date(),
): Project {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot?.sharedSceneLink) return rawProject;

  const entry = Object.entries(shot.sharedSceneLink.memberLayerIds).find(
    ([, mappedLayerId]) => mappedLayerId === layerId,
  );
  if (!entry) return rawProject;
  const [memberId] = entry;
  const existing = new Set(shot.sharedSceneLink.memberOverrides[memberId] ?? []);
  let added = false;
  for (const group of groups) {
    if (!existing.has(group)) {
      existing.add(group);
      added = true;
    }
  }
  if (!added) return rawProject;

  const nextShot: Shot = {
    ...shot,
    sharedSceneLink: {
      ...shot.sharedSceneLink,
      memberOverrides: {
        ...shot.sharedSceneLink.memberOverrides,
        [memberId]: [...existing],
      },
    },
  };

  return validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q39 (Pull / Restore Inheritance) / U08: Clears specified local override groups on a
 * linked Shot member and immediately re-applies the SharedScene definition's values.
 */
export function restoreSharedSceneInheritance(
  rawProject: Project,
  shotId: string,
  memberId: string,
  groups: readonly SharedSceneOverrideGroup[],
  now: () => Date = () => new Date(),
): Project {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot?.sharedSceneLink) throw new Error('该镜头未关联共享布景。');
  const sharedScene = (project.sharedScenes ?? []).find(
    (scene) => scene.id === shot.sharedSceneLink!.sharedSceneId,
  );
  if (!sharedScene) throw new Error('关联的共享布景不存在。');

  const removeSet = new Set(groups);
  const remaining = (shot.sharedSceneLink.memberOverrides[memberId] ?? []).filter(
    (group) => !removeSet.has(group),
  );
  const nextOverrides = { ...shot.sharedSceneLink.memberOverrides };
  if (remaining.length > 0) {
    nextOverrides[memberId] = remaining;
  } else {
    delete nextOverrides[memberId];
  }

  const nextShot = materializeSharedSceneIntoShot(
    {
      ...shot,
      sharedSceneLink: {
        ...shot.sharedSceneLink,
        memberOverrides: nextOverrides,
      },
    },
    sharedScene,
  );

  return validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q39 (Push to Source) / U08: Promotes the local instance's values for `groups` up into
 * the SharedScene definition, clears those override groups on the source shot, and
 * propagates to all OTHER linked shots that still inherit those groups — while strictly
 * preserving OTHER shots' own local overrides!
 */
export function pushLocalOverrideToSharedScene(
  rawProject: Project,
  shotId: string,
  memberId: string,
  groups: readonly SharedSceneOverrideGroup[],
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly affectedShotIds: readonly string[] } {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot?.sharedSceneLink) throw new Error('该镜头未关联共享布景。');
  const sharedScene = (project.sharedScenes ?? []).find(
    (scene) => scene.id === shot.sharedSceneLink!.sharedSceneId,
  );
  if (!sharedScene) throw new Error('关联的共享布景不存在。');
  const localLayerId = shot.sharedSceneLink.memberLayerIds[memberId];
  const localLayer = localLayerId
    ? shot.layers.find((layer) => layer.id === localLayerId)
    : undefined;
  const member = sharedScene.members.find((candidate) => candidate.memberId === memberId);
  if (!localLayer || !member) throw new Error('未找到对应的共享成员或本地图层。');

  const groupSet = new Set(groups);
  const patch: Record<string, unknown> = {};
  if (groupSet.has('transform')) {
    patch.x = localLayer.x;
    patch.y = localLayer.y;
    patch.scaleX = localLayer.scaleX;
    patch.scaleY = localLayer.scaleY;
    patch.rotationDeg = localLayer.rotationDeg;
    patch.flipX = localLayer.flipX;
  }
  if (groupSet.has('appearance')) {
    patch.opacity = localLayer.opacity;
    patch.visible = localLayer.visible;
    patch.visualEffects = localLayer.visualEffects
      ? structuredClone(localLayer.visualEffects)
      : undefined;
  }
  if (groupSet.has('layout')) {
    patch.zIndex = localLayer.zIndex;
    patch.depth = localLayer.depth;
    patch.cameraSpace = localLayer.cameraSpace;
  }
  if (groupSet.has('source')) {
    patch.source = structuredClone(localLayer.source);
  }
  if (groupSet.has('contacts')) patch.contactMarks = localLayer.contactMarks && structuredClone(localLayer.contactMarks);
  if (groupSet.has('hierarchy')) {
    const parentEntry = localLayer.parentLayerId
      ? Object.entries(shot.sharedSceneLink.memberLayerIds).find(
          ([, mappedId]) => mappedId === localLayer.parentLayerId,
        )
      : undefined;
    patch.parentMemberId = parentEntry ? parentEntry[0] : undefined;
  }

  // First clear the pushed groups on the source shot so it resumes inheriting the promoted value
  const clearedSource = restoreSharedSceneInheritance(
    project,
    shotId,
    memberId,
    groups,
    now,
  );
  return updateSharedSceneMember(
    clearedSource,
    sharedScene.id,
    memberId,
    patch as SharedSceneMemberPatch,
    now,
  );
}

/**
 * Q43/U09: Detaches a Shot from its SharedScene, keeping the exact current materialized
 * effective layout, animations, local overrides, and shared asset/character refs intact.
 */
export function detachShotFromSharedScene(
  rawProject: Project,
  shotId: string,
  now: () => Date = () => new Date(),
): Project {
  const project = readEditBase(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot?.sharedSceneLink) return rawProject;

  const copy: Shot = { ...shot };
  delete copy.sharedSceneLink;

  return validateProjectEdit(project, {
    ...project,
    shots: project.shots.map((candidate) => (candidate.id === shot.id ? copy : candidate)),
    updatedAt: now().toISOString(),
  });
}

export type DeleteSharedScenePolicy =
  | { readonly kind: 'reject-if-linked' }
  | { readonly kind: 'detach-linked' }
  | { readonly kind: 'replace-with'; readonly targetSharedSceneId: string };

/**
 * Q43: Safely deletes a SharedSceneDefinition. NEVER deletes linked shots; either
 * rejects while references exist, detaches all linked shots cleanly, or re-links.
 */
export function deleteSharedScene(
  rawProject: Project,
  sharedSceneId: string,
  policy: DeleteSharedScenePolicy = { kind: 'reject-if-linked' },
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly affectedShotIds: readonly string[] } {
  const project = readEditBase(rawProject);
  const scene = (project.sharedScenes ?? []).find((candidate) => candidate.id === sharedSceneId);
  if (!scene) return { project: rawProject, affectedShotIds: [] };

  const linkedShots = project.shots.filter(
    (shot) => shot.sharedSceneLink?.sharedSceneId === sharedSceneId,
  );
  if (linkedShots.length > 0 && policy.kind === 'reject-if-linked') {
    throw new Error(
      `共享布景“${scene.name}”仍被 ${linkedShots.length} 个镜头关联，请先解除关联或替换来源。`,
    );
  }

  let working = project;
  const affectedShotIds = linkedShots.map((shot) => shot.id);
  if (policy.kind === 'detach-linked') {
    for (const shot of linkedShots) {
      working = detachShotFromSharedScene(working, shot.id, now);
    }
  } else if (policy.kind === 'replace-with') {
    if (policy.targetSharedSceneId === sharedSceneId) {
      throw new Error('替换目标不能是当前正在删除的共享布景。');
    }
    for (const shot of linkedShots) {
      working = detachShotFromSharedScene(working, shot.id, now);
      working = linkExistingShotToSharedScene(working, shot.id, policy.targetSharedSceneId, {}, now);
    }
  }

  const remainingScenes = (working.sharedScenes ?? []).filter(
    (candidate) => candidate.id !== sharedSceneId,
  );
  const updated: Project = {
    ...working,
    updatedAt: now().toISOString(),
  };
  if (remainingScenes.length > 0) {
    updated.sharedScenes = remainingScenes;
  } else {
    delete updated.sharedScenes;
  }

  return {
    project: validateProjectEdit(project, updated),
    affectedShotIds,
  };
}
