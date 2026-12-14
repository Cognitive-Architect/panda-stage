import {
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
  LAYER_MAX_SCALE,
  LAYER_MIN_SCALE,
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
} from '../constants';
import {
  isFlaGraphicDefinition,
  ProjectSchema,
  type AnimationKey,
  type AnimationProperty,
  type AnimationTargetRef,
  type AnimationTrack,
  type Layer,
  type Project,
} from '../models';
import { pruneFlaGraphicInstanceTransformOverrides } from '../models/flaGraphicInstanceOverrides';
import {
  hasLayerVisualEffects,
  LayerVisualEffectsSchema,
  type LayerVisualEffects,
} from '../models/layerVisualEffects';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { LayerService, normalizeLayerRotation } from './LayerService';
import { resolveLayerParentByMode, type ScopedLayerAddress } from './SemanticSelectionService';

function quantizeToFrameTime(timeMs: number): number {
  return frameTimeMs(frameIndexForTimeMs(timeMs));
}

const layerService = new LayerService();

export type BatchNumericMode = 'absolute' | 'relative' | 'factor';

export interface ScopedBatchPropertyPatch {
  readonly x?: { readonly mode: 'absolute' | 'relative'; readonly value: number };
  readonly y?: { readonly mode: 'absolute' | 'relative'; readonly value: number };
  readonly scale?: { readonly mode: BatchNumericMode; readonly value: number };
  readonly scaleX?: { readonly mode: BatchNumericMode; readonly value: number };
  readonly scaleY?: { readonly mode: BatchNumericMode; readonly value: number };
  readonly rotationDeg?: { readonly mode: 'absolute' | 'relative'; readonly value: number };
  readonly opacity?: { readonly mode: BatchNumericMode; readonly value: number };
  readonly visible?: boolean;
  readonly flipX?: boolean;
  readonly visualEffects?: LayerVisualEffects | null;
}

export interface ScopedBatchSkip {
  readonly shotId: string;
  readonly layerId: string;
  readonly reason: string;
}

export interface ScopedBatchEditResult {
  readonly project: Project;
  readonly applied: readonly ScopedLayerAddress[];
  readonly skipped: readonly ScopedBatchSkip[];
}

function clampScale(value: number): number {
  return Math.min(LAYER_MAX_SCALE, Math.max(LAYER_MIN_SCALE, value));
}

function clampCoord(value: number, limit: number): number {
  return Math.min(limit, Math.max(0, value));
}

function clampOpacity(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function applyNumeric(current: number, mode: BatchNumericMode, value: number): number {
  if (!Number.isFinite(value)) throw new Error('批量编辑数值必须是有限数字。');
  if (mode === 'absolute') return value;
  if (mode === 'relative') return current + value;
  return current * value;
}

/**
 * Q16/Q17/Q23/U01: Applies a structured property patch across explicit
 * `{ shotId, layerId }` targets (single-shot or cross-shot) in ONE immutable
 * Project candidate. Locked/background/incompatible targets are reported as skipped.
 */
export function applyScopedBatchPropertyEdit(
  rawProject: Project,
  targets: readonly ScopedLayerAddress[],
  patch: ScopedBatchPropertyPatch,
  now: () => Date = () => new Date(),
): ScopedBatchEditResult {
  if (targets.length === 0) {
    return { project: rawProject, applied: [], skipped: [] };
  }

  const normalizedEffects =
    patch.visualEffects === undefined
      ? undefined
      : patch.visualEffects === null || !hasLayerVisualEffects(patch.visualEffects)
        ? null
        : LayerVisualEffectsSchema.parse(patch.visualEffects);

  const applied: ScopedLayerAddress[] = [];
  const skipped: ScopedBatchSkip[] = [];
  const seen = new Set<string>();

  const targetsByShot = new Map<string, string[]>();
  for (const addr of targets) {
    const key = `${addr.shotId}::${addr.layerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = targetsByShot.get(addr.shotId) ?? [];
    list.push(addr.layerId);
    targetsByShot.set(addr.shotId, list);
  }

  let changed = false;
  const nextShots = rawProject.shots.map((shot) => {
    const shotLayerIds = targetsByShot.get(shot.id);
    if (!shotLayerIds || shotLayerIds.length === 0) return shot;
    const requestedSet = new Set(shotLayerIds);
    const existingSet = new Set(shot.layers.map((layer) => layer.id));

    for (const id of shotLayerIds) {
      if (!existingSet.has(id)) {
        skipped.push({ shotId: shot.id, layerId: id, reason: '图层已不存在。' });
      }
    }

    let shotChanged = false;
    const nextLayers = shot.layers.map((layer) => {
      if (!requestedSet.has(layer.id)) return layer;
      if (layer.id === shot.backgroundLayerId) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '背景图层不参与普通批量属性编辑。' });
        return layer;
      }
      if (layer.locked) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '图层已锁定。' });
        return layer;
      }

      const isControl = layer.source.kind === 'control';
      let nextLayer: Layer = layer;

      if (patch.x !== undefined) {
        const x = clampCoord(applyNumeric(nextLayer.x, patch.x.mode, patch.x.value), PROJECT_WIDTH);
        if (x !== nextLayer.x) nextLayer = { ...nextLayer, x };
      }
      if (patch.y !== undefined) {
        const y = clampCoord(applyNumeric(nextLayer.y, patch.y.mode, patch.y.value), PROJECT_HEIGHT);
        if (y !== nextLayer.y) nextLayer = { ...nextLayer, y };
      }
      if (patch.scale !== undefined) {
        if (patch.scale.mode === 'factor') {
          if (patch.scale.value <= 0) throw new Error('缩放比例因子必须大于 0。');
          const sx = clampScale(nextLayer.scaleX * patch.scale.value);
          const sy = clampScale(nextLayer.scaleY * patch.scale.value);
          if (sx !== nextLayer.scaleX || sy !== nextLayer.scaleY) {
            nextLayer = { ...nextLayer, scaleX: sx, scaleY: sy };
          }
        } else {
          const ratio = nextLayer.scaleY / Math.max(LAYER_MIN_SCALE, nextLayer.scaleX);
          const nextSx = clampScale(applyNumeric(nextLayer.scaleX, patch.scale.mode, patch.scale.value));
          const nextSy = clampScale(nextSx * ratio);
          if (nextSx !== nextLayer.scaleX || nextSy !== nextLayer.scaleY) {
            nextLayer = { ...nextLayer, scaleX: nextSx, scaleY: nextSy };
          }
        }
      }
      if (patch.scaleX !== undefined) {
        const sx = clampScale(applyNumeric(nextLayer.scaleX, patch.scaleX.mode, patch.scaleX.value));
        if (sx !== nextLayer.scaleX) nextLayer = { ...nextLayer, scaleX: sx };
      }
      if (patch.scaleY !== undefined) {
        const sy = clampScale(applyNumeric(nextLayer.scaleY, patch.scaleY.mode, patch.scaleY.value));
        if (sy !== nextLayer.scaleY) nextLayer = { ...nextLayer, scaleY: sy };
      }
      if (patch.rotationDeg !== undefined) {
        const rot = normalizeLayerRotation(
          applyNumeric(nextLayer.rotationDeg, patch.rotationDeg.mode, patch.rotationDeg.value),
        );
        if (rot !== nextLayer.rotationDeg) nextLayer = { ...nextLayer, rotationDeg: rot };
      }
      if (patch.opacity !== undefined && !isControl) {
        const opacity = clampOpacity(applyNumeric(nextLayer.opacity, patch.opacity.mode, patch.opacity.value));
        if (opacity !== nextLayer.opacity) nextLayer = { ...nextLayer, opacity };
      }
      if (patch.visible !== undefined && !isControl) {
        if (patch.visible !== nextLayer.visible) nextLayer = { ...nextLayer, visible: patch.visible };
      }
      if (patch.flipX !== undefined && !isControl) {
        if (patch.flipX !== nextLayer.flipX) nextLayer = { ...nextLayer, flipX: patch.flipX };
      }
      if (normalizedEffects !== undefined && !isControl) {
        if (normalizedEffects === null) {
          if (nextLayer.visualEffects !== undefined) {
            const copy = { ...nextLayer };
            delete copy.visualEffects;
            nextLayer = copy;
          }
        } else {
          nextLayer = { ...nextLayer, visualEffects: normalizedEffects };
        }
      }

      if (nextLayer !== layer) {
        shotChanged = true;
        applied.push({ shotId: shot.id, layerId: layer.id });
      }
      return nextLayer;
    });

    if (!shotChanged) return shot;
    changed = true;
    // Q37: Ordinary shot-level editing of a SharedScene-linked layer marks the
    // edited business property groups as local overrides automatically.
    let nextSharedLink = shot.sharedSceneLink;
    if (nextSharedLink) {
      const editedGroups: ('transform' | 'appearance')[] = [];
      if (
        patch.x !== undefined ||
        patch.y !== undefined ||
        patch.scale !== undefined ||
        patch.scaleX !== undefined ||
        patch.scaleY !== undefined ||
        patch.rotationDeg !== undefined ||
        patch.flipX !== undefined
      ) {
        editedGroups.push('transform');
      }
      if (
        patch.opacity !== undefined ||
        patch.visible !== undefined ||
        patch.visualEffects !== undefined
      ) {
        editedGroups.push('appearance');
      }
      if (editedGroups.length > 0) {
        const nextOverrides = { ...nextSharedLink.memberOverrides };
        for (const addr of applied) {
          if (addr.shotId !== shot.id) continue;
          const entry = Object.entries(nextSharedLink.memberLayerIds).find(
            ([, localId]) => localId === addr.layerId,
          );
          if (!entry) continue;
          const [memberId] = entry;
          const merged = new Set(nextOverrides[memberId] ?? []);
          for (const g of editedGroups) merged.add(g);
          nextOverrides[memberId] = [...merged];
        }
        nextSharedLink = { ...nextSharedLink, memberOverrides: nextOverrides };
      }
    }
    return {
      ...shot,
      layers: nextLayers,
      ...(nextSharedLink ? { sharedSceneLink: nextSharedLink } : {}),
    };
  });

  if (!changed) {
    return { project: rawProject, applied: [], skipped };
  }

  return {
    project: ProjectSchema.parse({
      ...rawProject,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    applied,
    skipped,
  };
}

export interface GroupSpatialTransformInput {
  readonly shotId: string;
  readonly layerIds: readonly string[];
  readonly activeLayerId?: string | null;
  readonly pivotMode?: 'selection-center' | 'active-layer' | 'custom';
  readonly customPivot?: { readonly x: number; readonly y: number };
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly scaleFactor?: number;
  readonly rotationDeltaDeg?: number;
  readonly timeMs?: number;
}

export interface GroupSpatialTransformResult {
  readonly project: Project;
  readonly pivot: { readonly x: number; readonly y: number };
  readonly transformedLayerIds: readonly string[];
  readonly skippedAncestorChildren: readonly string[];
}

/**
 * Q17/U02: Transforms a multi-selection as a unified spatial group around an
 * explicit pivot (selection center, active reference layer, or custom point).
 * - Rejects locked layers or mixed camera spaces before applying (whole-group integrity Q15).
 * - Automatically excludes descendants whose ancestor is also selected so
 *   parent+child multi-selection NEVER double-transforms children!
 */
export function applyGroupSpatialTransform(
  rawProject: Project,
  input: GroupSpatialTransformInput,
  now: () => Date = () => new Date(),
): GroupSpatialTransformResult {
  const shot = rawProject.shots.find((candidate) => candidate.id === input.shotId);
  if (!shot) throw new Error('指定镜头不存在。');

  const uniqueIds = [...new Set(input.layerIds)].filter((id) => id !== shot.backgroundLayerId);
  const selectedLayers = uniqueIds
    .map((id) => shot.layers.find((layer) => layer.id === id))
    .filter((layer): layer is Layer => layer !== undefined);

  if (selectedLayers.length === 0) {
    throw new Error('请先选择要整体变换的图层。');
  }

  const locked = selectedLayers.filter((layer) => layer.locked);
  if (locked.length > 0) {
    throw new Error(`整体空间变换包含 ${locked.length} 个已锁定图层，请先解锁或移出选区。`);
  }

  const cameraSpaces = new Set(selectedLayers.map((layer) => layer.cameraSpace ?? 'world'));
  if (cameraSpaces.size > 1) {
    throw new Error('整体空间变换不支持同时混合舞台坐标与相机坐标图层。');
  }

  // Prevent double-transform when both a parent and its descendant are selected.
  const selectedSet = new Set(selectedLayers.map((layer) => layer.id));
  const timeMs = input.timeMs ?? 0;
  const skippedAncestorChildren: string[] = [];
  const rootSelected: Layer[] = [];
  const layerMap = new Map(shot.layers.map((layer) => [layer.id, layer]));

  for (const layer of selectedLayers) {
    let hasSelectedAncestor = false;
    const visited = new Set<string>([layer.id]);
    let current: Layer | undefined = layer;
    while (current) {
      const parentId = resolveLayerParentByMode(current, 'effective-at-time', timeMs);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      if (selectedSet.has(parentId)) {
        hasSelectedAncestor = true;
        break;
      }
      current = layerMap.get(parentId);
    }
    if (hasSelectedAncestor) {
      skippedAncestorChildren.push(layer.id);
    } else {
      rootSelected.push(layer);
    }
  }

  // Compute pivot from initial poses
  let pivot: { x: number; y: number };
  if (input.pivotMode === 'custom' && input.customPivot) {
    pivot = { x: input.customPivot.x, y: input.customPivot.y };
  } else if (input.pivotMode === 'active-layer' && input.activeLayerId) {
    const active = selectedLayers.find((layer) => layer.id === input.activeLayerId) ?? rootSelected[0]!;
    pivot = { x: active.x, y: active.y };
  } else {
    const xs = rootSelected.map((layer) => layer.x);
    const ys = rootSelected.map((layer) => layer.y);
    pivot = {
      x: (Math.min(...xs) + Math.max(...xs)) / 2,
      y: (Math.min(...ys) + Math.max(...ys)) / 2,
    };
  }

  const dx = input.deltaX ?? 0;
  const dy = input.deltaY ?? 0;
  const scaleFactor = input.scaleFactor ?? 1;
  const rotDeltaDeg = input.rotationDeltaDeg ?? 0;

  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(scaleFactor) || !Number.isFinite(rotDeltaDeg)) {
    throw new Error('整体变换参数必须是有限数字。');
  }
  if (scaleFactor <= 0) {
    throw new Error('整体缩放因子必须大于 0。');
  }
  if (dx === 0 && dy === 0 && scaleFactor === 1 && rotDeltaDeg === 0) {
    return {
      project: rawProject,
      pivot,
      transformedLayerIds: [],
      skippedAncestorChildren,
    };
  }

  const rad = (rotDeltaDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rootIdSet = new Set(rootSelected.map((layer) => layer.id));

  const nextLayers = shot.layers.map((layer) => {
    if (!rootIdSet.has(layer.id)) return layer;
    const relX = (layer.x - pivot.x) * scaleFactor;
    const relY = (layer.y - pivot.y) * scaleFactor;
    const rotX = relX * cos - relY * sin;
    const rotY = relX * sin + relY * cos;

    const nextX = clampCoord(pivot.x + rotX + dx, PROJECT_WIDTH);
    const nextY = clampCoord(pivot.y + rotY + dy, PROJECT_HEIGHT);
    const nextScaleX = clampScale(layer.scaleX * scaleFactor);
    const nextScaleY = clampScale(layer.scaleY * scaleFactor);
    const nextRot = normalizeLayerRotation(layer.rotationDeg + rotDeltaDeg);

    return {
      ...layer,
      x: nextX,
      y: nextY,
      scaleX: nextScaleX,
      scaleY: nextScaleY,
      rotationDeg: nextRot,
    };
  });

  const nextProject = ProjectSchema.parse({
    ...rawProject,
    shots: rawProject.shots.map((candidate) =>
      candidate.id === shot.id ? { ...candidate, layers: nextLayers } : candidate,
    ),
    updatedAt: now().toISOString(),
  });

  return {
    project: nextProject,
    pivot,
    transformedLayerIds: rootSelected.map((layer) => layer.id),
    skippedAncestorChildren,
  };
}

export type SelectivePasteGroup =
  | 'transform'
  | 'opacity'
  | 'visible'
  | 'visualEffects'
  | 'expression'
  | 'playback'
  | 'motionKeys';

export interface SelectiveLayerSnapshot {
  readonly sourceKind: Layer['source']['kind'];
  readonly sourceTimeMs: number;
  readonly transform: {
    readonly x: number;
    readonly y: number;
    readonly scaleX: number;
    readonly scaleY: number;
    readonly rotationDeg: number;
    readonly flipX: boolean;
  };
  readonly opacity: number;
  readonly visible: boolean;
  readonly visualEffects?: LayerVisualEffects;
  readonly expressionId?: string;
  readonly characterId?: string;
  readonly animationPlayback?: Layer['animationPlayback'];
  /** Root layer motion tracks stripped of the source layerId so pasting always remaps to target. */
  readonly rootMotionTracks: readonly {
    readonly property: AnimationProperty;
    readonly keys: readonly AnimationKey[];
  }[];
}

export interface SelectivePasteOptions {
  readonly groups: readonly SelectivePasteGroup[];
  readonly targetTimeMs?: number;
  readonly timeAnchor?: 'preserve-times' | 'align-to-target-time';
  readonly keyOverwrite?: 'merge' | 'replace-range';
}

/**
 * Q18: Captures a typed, layerId-independent snapshot from a single active source layer.
 */
export function captureSelectiveLayerSnapshot(
  project: Project,
  source: ScopedLayerAddress,
  sourceTimeMs = 0,
): SelectiveLayerSnapshot {
  const shot = project.shots.find((candidate) => candidate.id === source.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === source.layerId);
  if (!shot || !layer) throw new Error('源图层已不存在，无法捕获属性快照。');

  const rootMotionTracks = (layer.shotMotion?.tracks ?? [])
    .filter((track) => track.target.kind === 'layer' && track.target.layerId === layer.id)
    .map((track) => ({
      property: track.property,
      keys: track.keys.map((key) => ({ ...key })),
    }));

  return {
    sourceKind: layer.source.kind,
    sourceTimeMs,
    transform: {
      x: layer.x,
      y: layer.y,
      scaleX: layer.scaleX,
      scaleY: layer.scaleY,
      rotationDeg: layer.rotationDeg,
      flipX: layer.flipX,
    },
    opacity: layer.opacity,
    visible: layer.visible,
    ...(layer.visualEffects ? { visualEffects: structuredClone(layer.visualEffects) } : {}),
    ...(layer.source.kind === 'character'
      ? {
          characterId: layer.source.characterId,
          ...(layer.source.expressionId ? { expressionId: layer.source.expressionId } : {}),
        }
      : {}),
    ...(layer.animationPlayback ? { animationPlayback: { ...layer.animationPlayback } } : {}),
    rootMotionTracks,
  };
}

/**
 * Q18: Selectively pastes only the requested property groups onto target layers,
 * preserving unselected properties/keys and remapping motion track layerIds cleanly.
 */
export function applySelectivePaste(
  rawProject: Project,
  snapshot: SelectiveLayerSnapshot,
  targets: readonly ScopedLayerAddress[],
  options: SelectivePasteOptions,
  now: () => Date = () => new Date(),
): ScopedBatchEditResult {
  const groupSet = new Set(options.groups);
  if (groupSet.size === 0 || targets.length === 0) {
    return { project: rawProject, applied: [], skipped: [] };
  }

  const timeAnchor = options.timeAnchor ?? 'preserve-times';
  const keyOverwrite = options.keyOverwrite ?? 'merge';
  const targetTimeMs = options.targetTimeMs ?? 0;

  const applied: ScopedLayerAddress[] = [];
  const skipped: ScopedBatchSkip[] = [];
  const targetsByShot = new Map<string, string[]>();
  const seen = new Set<string>();

  for (const addr of targets) {
    const key = `${addr.shotId}::${addr.layerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = targetsByShot.get(addr.shotId) ?? [];
    list.push(addr.layerId);
    targetsByShot.set(addr.shotId, list);
  }

  let changed = false;
  const nextShots = rawProject.shots.map((shot) => {
    const ids = targetsByShot.get(shot.id);
    if (!ids?.length) return shot;
    const requested = new Set(ids);

    let shotChanged = false;
    const nextLayers = shot.layers.map((layer) => {
      if (!requested.has(layer.id)) return layer;
      if (layer.id === shot.backgroundLayerId) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '背景图层不支持选择性粘贴。' });
        return layer;
      }
      if (layer.locked) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '图层已锁定。' });
        return layer;
      }

      let nextLayer: Layer = layer;
      const isControl = layer.source.kind === 'control';

      if (groupSet.has('transform')) {
        nextLayer = {
          ...nextLayer,
          x: snapshot.transform.x,
          y: snapshot.transform.y,
          scaleX: snapshot.transform.scaleX,
          scaleY: snapshot.transform.scaleY,
          rotationDeg: snapshot.transform.rotationDeg,
          flipX: isControl ? nextLayer.flipX : snapshot.transform.flipX,
        };
      }
      if (groupSet.has('opacity') && !isControl) {
        nextLayer = { ...nextLayer, opacity: snapshot.opacity };
      }
      if (groupSet.has('visible') && !isControl) {
        nextLayer = { ...nextLayer, visible: snapshot.visible };
      }
      if (groupSet.has('visualEffects') && !isControl) {
        if (snapshot.visualEffects) {
          nextLayer = { ...nextLayer, visualEffects: structuredClone(snapshot.visualEffects) };
        } else {
          const copy = { ...nextLayer };
          delete copy.visualEffects;
          nextLayer = copy;
        }
      }
      if (
        groupSet.has('expression') &&
        snapshot.expressionId &&
        nextLayer.source.kind === 'character'
      ) {
        const targetChar = rawProject.characters.find(
          (character) =>
            nextLayer.source.kind === 'character' && character.id === nextLayer.source.characterId,
        );
        const compatibleExpression = targetChar?.expressions?.some(
          (expr) => expr.id === snapshot.expressionId,
        );
        if (compatibleExpression) {
          nextLayer = {
            ...nextLayer,
            source: { ...nextLayer.source, expressionId: snapshot.expressionId },
          };
        }
      }
      if (
        groupSet.has('playback') &&
        snapshot.animationPlayback &&
        nextLayer.source.kind === 'animation'
      ) {
        nextLayer = {
          ...nextLayer,
          animationPlayback: { ...snapshot.animationPlayback },
        };
      }
      if (groupSet.has('motionKeys') && snapshot.rootMotionTracks.length > 0) {
        const existingTracks = nextLayer.shotMotion?.tracks ?? [];
        const updatedTracks = [...existingTracks];

        for (const srcTrack of snapshot.rootMotionTracks) {
          const timeShift =
            timeAnchor === 'align-to-target-time'
              ? quantizeToFrameTime(targetTimeMs) - (srcTrack.keys[0]?.timeMs ?? 0)
              : 0;
          const shiftedKeys = srcTrack.keys
            .map((key) => ({
              ...key,
              timeMs: Math.max(0, Math.min(shot.durationMs, quantizeToFrameTime(key.timeMs + timeShift))),
            }))
            .filter((key) => isValidFrameTime(key.timeMs));

          if (shiftedKeys.length === 0) continue;
          const rangeMin = Math.min(...shiftedKeys.map((k) => k.timeMs));
          const rangeMax = Math.max(...shiftedKeys.map((k) => k.timeMs));

          const targetRef: AnimationTargetRef = { kind: 'layer', layerId: nextLayer.id };
          const existingIdx = updatedTracks.findIndex(
            (candidate) =>
              candidate.target.kind === 'layer' &&
              candidate.target.layerId === nextLayer.id &&
              candidate.property === srcTrack.property,
          );

          const baseKeys: AnimationKey[] =
            existingIdx >= 0
              ? updatedTracks[existingIdx]!.keys.filter((key) => {
                  if (key.timeMs === 0) return true;
                  if (keyOverwrite === 'replace-range') {
                    return key.timeMs < rangeMin || key.timeMs > rangeMax;
                  }
                  return true;
                })
              : [{ timeMs: 0, value: srcTrack.keys[0]!.value, interpolationToNext: 'linear' }];

          const byTime = new Map<number, AnimationKey>(baseKeys.map((k) => [k.timeMs, k]));
          for (const key of shiftedKeys) {
            byTime.set(key.timeMs, key);
          }
          if (!byTime.has(0)) {
            byTime.set(0, { timeMs: 0, value: shiftedKeys[0]!.value, interpolationToNext: 'linear' });
          }
          const mergedKeys = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);

          const nextTrack: AnimationTrack = {
            target: targetRef,
            property: srcTrack.property,
            keys: mergedKeys,
          };
          if (existingIdx >= 0) {
            updatedTracks[existingIdx] = nextTrack;
          } else {
            updatedTracks.push(nextTrack);
          }
        }

        nextLayer = {
          ...nextLayer,
          shotMotion: {
            ...(nextLayer.shotMotion ?? {}),
            tracks: updatedTracks,
          },
        };
      }

      if (nextLayer !== layer && JSON.stringify(nextLayer) === JSON.stringify(layer)) return layer;
      if (nextLayer !== layer) {
        shotChanged = true;
        applied.push({ shotId: shot.id, layerId: layer.id });
      }
      return nextLayer;
    });

    if (!shotChanged) return shot;
    changed = true;
    return { ...shot, layers: nextLayers };
  });

  if (!changed) {
    return { project: rawProject, applied: [], skipped };
  }

  return {
    project: ProjectSchema.parse({
      ...rawProject,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    applied,
    skipped,
  };
}

export interface ShotKeyframeValueEditTarget {
  readonly domain?: 'shot';
  readonly shotId: string;
  readonly layerId: string;
  readonly target: AnimationTargetRef;
  readonly property: AnimationProperty;
  readonly timeMs: number;
}

export interface SourceKeyframeValueEditTarget {
  readonly domain: 'source';
  readonly characterId: string;
  readonly actionId: string;
  readonly partId: string;
  readonly property: AnimationProperty;
  readonly timeMs: number;
}

export type KeyframeValueEditTarget =
  | ShotKeyframeValueEditTarget
  | SourceKeyframeValueEditTarget;

function sameTargetRef(left: AnimationTargetRef, right: AnimationTargetRef): boolean {
  if (left.kind !== right.kind || left.layerId !== right.layerId) return false;
  if (left.kind === 'character-part' && right.kind === 'character-part') {
    return left.partId === right.partId;
  }
  if (left.kind === 'character-bone' && right.kind === 'character-bone') {
    return left.boneId === right.boneId;
  }
  if (left.kind === 'character-node' && right.kind === 'character-node') {
    return left.nodeId === right.nodeId;
  }
  return true;
}

function clampKeyframePropertyValue(
  property: AnimationProperty,
  value: number,
  isPartOrBone: boolean,
): number {
  if (property === 'transform.scaleX' || property === 'transform.scaleY') {
    return isPartOrBone
      ? Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, value))
      : clampScale(value);
  }
  if (property === 'appearance.opacity') {
    return clampOpacity(value);
  }
  if (property === 'appearance.visible') {
    return value >= 0.5 ? 1 : 0;
  }
  return value;
}

/**
 * Q19 / R001: Batch-edits values of explicitly selected keyframes across:
 * - SHOT domain (`layer.shotMotion.tracks`: root layer, character-part, character-bone, character-node)
 * - SOURCE domain (`character.actions[]` layered tracks)
 * using absolute, relative, or factor semantics while preserving timestamps,
 * interpolation curves, and all unselected tracks/keys.
 */
export function applyBatchKeyframeValueEdit(
  rawProject: Project,
  selectedKeys: readonly KeyframeValueEditTarget[],
  mode: BatchNumericMode,
  value: number,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly editedCount: number } {
  if (!Number.isFinite(value)) throw new Error('关键帧目标数值必须是有限数字。');
  if (selectedKeys.length === 0) return { project: rawProject, editedCount: 0 };
  if (mode === 'relative' && value === 0) return { project: rawProject, editedCount: 0 };
  if (mode === 'factor' && value === 1) return { project: rawProject, editedCount: 0 };

  const shotTargets: ShotKeyframeValueEditTarget[] = [];
  const sourceTargets: SourceKeyframeValueEditTarget[] = [];
  for (const item of selectedKeys) {
    if (item.domain === 'source') {
      sourceTargets.push(item);
    } else {
      shotTargets.push(item);
    }
  }

  let editedCount = 0;
  const nextShots =
    shotTargets.length === 0
      ? rawProject.shots
      : rawProject.shots.map((shot) => {
          const shotSelections = shotTargets.filter((item) => item.shotId === shot.id);
          if (shotSelections.length === 0) return shot;

          let shotChanged = false;
          const nextLayers = shot.layers.map((layer) => {
            const layerSelections = shotSelections.filter((item) => item.layerId === layer.id);
            if (layerSelections.length === 0 || layer.locked || !layer.shotMotion) return layer;

            let layerChanged = false;
            const nextTracks = layer.shotMotion.tracks.map((track) => {
              const matchingTimes = new Set(
                layerSelections
                  .filter(
                    (item) =>
                      item.property === track.property && sameTargetRef(item.target, track.target),
                  )
                  .map((item) => item.timeMs),
              );
              if (matchingTimes.size === 0) return track;

              let trackChanged = false;
              const isPartOrBone = track.target.kind !== 'layer';
              const nextKeys = track.keys.map((key) => {
                if (!matchingTimes.has(key.timeMs)) return key;
                const nextValue = clampKeyframePropertyValue(
                  track.property,
                  applyNumeric(key.value, mode, value),
                  isPartOrBone,
                );
                if (nextValue === key.value) return key;
                trackChanged = true;
                editedCount += 1;
                return { ...key, value: nextValue };
              });

              if (!trackChanged) return track;
              layerChanged = true;
              return { ...track, keys: nextKeys };
            });

            if (!layerChanged) return layer;
            shotChanged = true;
            return {
              ...layer,
              shotMotion: { ...layer.shotMotion, tracks: nextTracks },
            };
          });

          return shotChanged ? { ...shot, layers: nextLayers } : shot;
        });

  const nextCharacters =
    sourceTargets.length === 0
      ? rawProject.characters
      : rawProject.characters.map((character) => {
          if (character.mode !== 'adaptive-parts' || !character.actions?.length) {
            return character;
          }
          const charSelections = sourceTargets.filter((item) => item.characterId === character.id);
          if (charSelections.length === 0) return character;

          let charChanged = false;
          const nextActions = character.actions.map((action) => {
            if (!('kind' in action) || action.kind !== 'layered') return action;
            const actionSelections = charSelections.filter((item) => item.actionId === action.id);
            if (actionSelections.length === 0) return action;

            let actionChanged = false;
            const nextTracks = action.tracks.map((track) => {
              const matchingTimes = new Set(
                actionSelections
                  .filter(
                    (item) => item.partId === track.partId && item.property === track.property,
                  )
                  .map((item) => item.timeMs),
              );
              if (matchingTimes.size === 0) return track;

              let trackChanged = false;
              const nextKeys = track.keys.map((key) => {
                if (!matchingTimes.has(key.timeMs)) return key;
                const nextValue = clampKeyframePropertyValue(
                  track.property,
                  applyNumeric(key.value, mode, value),
                  true,
                );
                if (nextValue === key.value) return key;
                trackChanged = true;
                editedCount += 1;
                return { ...key, value: nextValue };
              });
              if (!trackChanged) return track;
              actionChanged = true;
              return { ...track, keys: nextKeys };
            });

            if (!actionChanged) return action;
            charChanged = true;
            return { ...action, tracks: nextTracks };
          });

          return charChanged ? { ...character, actions: nextActions } : character;
        });

  if (editedCount === 0) {
    return { project: rawProject, editedCount: 0 };
  }

  return {
    project: ProjectSchema.parse({
      ...rawProject,
      shots: nextShots,
      characters: nextCharacters,
      updatedAt: now().toISOString(),
    }),
    editedCount,
  };
}

export type InPlaceReplacementSource =
  | { readonly kind: 'asset'; readonly assetId: string }
  | { readonly kind: 'animation'; readonly animationId: string }
  | { readonly kind: 'video'; readonly assetId: string };

export interface InPlaceSourceReplaceOptions {
  readonly sizeAdaptation?: 'keep-transform' | 'fit-visual-size';
}

/**
 * Q22/U03: Replaces the underlying asset/animation/video source of explicitly
 * specified compatible layer instances IN PLACE, keeping layerId, coordinates,
 * parent relationships, motion tracks, visual effects, and playback settings.
 * Never deletes/recreates layers and never silently alters unspecified instances.
 */
export function replaceLayerSourceInPlace(
  rawProject: Project,
  targets: readonly ScopedLayerAddress[],
  replacement: InPlaceReplacementSource,
  options: InPlaceSourceReplaceOptions = {},
  now: () => Date = () => new Date(),
): ScopedBatchEditResult {
  const sizeAdaptation = options.sizeAdaptation ?? 'keep-transform';

  // Validate replacement target exists in project
  let replacementImageDims: { width: number; height: number } | null = null;
  if (replacement.kind === 'asset') {
    const asset = rawProject.assets.find((candidate) => candidate.id === replacement.assetId);
    if (!asset || asset.kind !== 'image') {
      throw new Error('目标图片素材不存在于当前工程中。');
    }
    replacementImageDims = { width: asset.width, height: asset.height };
  } else if (replacement.kind === 'animation') {
    const anim = rawProject.animations.find((candidate) => candidate.id === replacement.animationId);
    if (!anim) {
      throw new Error('目标动画定义不存在于当前工程中。');
    }
  } else if (replacement.kind === 'video') {
    const asset = rawProject.assets.find((candidate) => candidate.id === replacement.assetId);
    if (!asset || asset.kind !== 'video') {
      throw new Error('目标视频素材不存在于当前工程中。');
    }
  }

  const applied: ScopedLayerAddress[] = [];
  const skipped: ScopedBatchSkip[] = [];
  const seen = new Set<string>();
  const targetsByShot = new Map<string, string[]>();

  for (const addr of targets) {
    const key = `${addr.shotId}::${addr.layerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const list = targetsByShot.get(addr.shotId) ?? [];
    list.push(addr.layerId);
    targetsByShot.set(addr.shotId, list);
  }

  let changed = false;
  const nextShots = rawProject.shots.map((shot) => {
    const ids = targetsByShot.get(shot.id);
    if (!ids?.length) return shot;
    const requested = new Set(ids);

    let shotChanged = false;
    const nextLayers = shot.layers.map((layer) => {
      if (!requested.has(layer.id)) return layer;
      if (layer.locked) {
        skipped.push({ shotId: shot.id, layerId: layer.id, reason: '图层已锁定。' });
        return layer;
      }
      if (layer.source.kind !== replacement.kind) {
        skipped.push({
          shotId: shot.id,
          layerId: layer.id,
          reason: `图层类型（${layer.source.kind}）与替换源（${replacement.kind}）不兼容。`,
        });
        return layer;
      }

      if (replacement.kind === 'asset' && layer.source.kind === 'asset') {
        const currentAssetId = layer.source.assetId;
        if (currentAssetId === replacement.assetId) return layer;
        let nextScaleX = layer.scaleX;
        let nextScaleY = layer.scaleY;
        if (sizeAdaptation === 'fit-visual-size' && replacementImageDims) {
          const oldAsset = rawProject.assets.find(
            (candidate) => candidate.id === currentAssetId && candidate.kind === 'image',
          );
          if (oldAsset && oldAsset.kind === 'image' && replacementImageDims.width > 0 && replacementImageDims.height > 0) {
            nextScaleX = clampScale(layer.scaleX * (oldAsset.width / replacementImageDims.width));
            nextScaleY = clampScale(layer.scaleY * (oldAsset.height / replacementImageDims.height));
          }
        }
        shotChanged = true;
        applied.push({ shotId: shot.id, layerId: layer.id });
        return {
          ...layer,
          source: { kind: 'asset' as const, assetId: replacement.assetId },
          scaleX: nextScaleX,
          scaleY: nextScaleY,
        };
      }

      if (replacement.kind === 'animation' && layer.source.kind === 'animation') {
        if (layer.source.animationId === replacement.animationId) return layer;
        const targetAnim = rawProject.animations.find(
          (candidate) => candidate.id === replacement.animationId,
        );
        const copy: Layer = {
          ...layer,
          source: { kind: 'animation' as const, animationId: replacement.animationId },
        };
        // R001 (Q22): Preserve compatible FLA Graphic instance overrides rather than
        // silently clearing them. For compatible FLA Graphic targets, keep matching
        // transform/shape/text overrides; adapt source frame range bounds safely.
        if (targetAnim && isFlaGraphicDefinition(targetAnim) && targetAnim.structure) {
          if (copy.flaGraphicInstanceTransformOverrides) {
            const pruned = pruneFlaGraphicInstanceTransformOverrides(
              copy.flaGraphicInstanceTransformOverrides,
              targetAnim.structure,
              {
                instanceShapeOverrides: copy.flaGraphicInstanceShapeOverrides,
                sharedShapeOverrides: targetAnim.flaGraphicSharedShapeOverrides,
              },
            );
            if (pruned) {
              copy.flaGraphicInstanceTransformOverrides = pruned;
            } else {
              delete copy.flaGraphicInstanceTransformOverrides;
            }
          }
        }
        // Keep shape/text overrides non-destructively (never silently wipe authored data).
        if (targetAnim && copy.animationSourceRange) {
          const frameCount =
            isFlaGraphicDefinition(targetAnim) && targetAnim.structure
              ? targetAnim.structure.frames.length
              : targetAnim.frames.length;
          const maxFrameIdx = Math.max(0, frameCount - 1);
          if (copy.animationSourceRange.lastFrame > maxFrameIdx) {
            copy.animationSourceRange = {
              firstFrame: Math.min(copy.animationSourceRange.firstFrame, maxFrameIdx),
              lastFrame: maxFrameIdx,
            };
          }
        }
        if (copy.shotMotion?.graphicBasis && targetAnim && isFlaGraphicDefinition(targetAnim)) {
          copy.shotMotion = {
            ...copy.shotMotion,
            graphicBasis: {
              ...copy.shotMotion.graphicBasis,
              animationId: replacement.animationId,
            },
          };
        }
        shotChanged = true;
        applied.push({ shotId: shot.id, layerId: layer.id });
        return copy;
      }

      if (replacement.kind === 'video' && layer.source.kind === 'video') {
        if (layer.source.assetId === replacement.assetId) return layer;
        shotChanged = true;
        applied.push({ shotId: shot.id, layerId: layer.id });
        return {
          ...layer,
          source: { ...layer.source, assetId: replacement.assetId },
        };
      }

      return layer;
    });

    if (!shotChanged) return shot;
    changed = true;
    return { ...shot, layers: nextLayers };
  });

  if (!changed) {
    return { project: rawProject, applied: [], skipped };
  }

  return {
    project: ProjectSchema.parse({
      ...rawProject,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    applied,
    skipped,
  };
}

export type AudioInPlaceTarget =
  | { readonly shotId: string; readonly kind: 'audio-clip'; readonly clipId: string }
  | { readonly shotId: string; readonly kind: 'dialogue'; readonly dialogueId: string };

export interface AudioInPlaceReplaceResult {
  readonly project: Project;
  readonly applied: readonly AudioInPlaceTarget[];
  readonly skipped: readonly { readonly target: AudioInPlaceTarget; readonly reason: string }[];
}

/**
 * R001 (Q22/U03): Replaces the underlying audio asset on explicitly specified
 * AudioClip or Dialogue instances IN PLACE while preserving instance identity,
 * timeline start/end, role, volume, speaker/subtitle bindings, and anchors.
 */
export function replaceAudioAssetInPlace(
  rawProject: Project,
  targets: readonly AudioInPlaceTarget[],
  replacementAssetId: string,
  now: () => Date = () => new Date(),
): AudioInPlaceReplaceResult {
  const replacementAsset = rawProject.assets.find(
    (candidate) => candidate.id === replacementAssetId && candidate.kind === 'audio',
  );
  if (!replacementAsset || replacementAsset.kind !== 'audio') {
    throw new Error('目标音频素材不存在于当前工程中。');
  }
  const newDurationMs = replacementAsset.durationMs;

  const applied: AudioInPlaceTarget[] = [];
  const skipped: { target: AudioInPlaceTarget; reason: string }[] = [];
  const clipTargetsByShot = new Map<string, Set<string>>();
  const dialogueTargetsByShot = new Map<string, Set<string>>();

  for (const target of targets) {
    const shot = rawProject.shots.find((candidate) => candidate.id === target.shotId);
    if (!shot) {
      skipped.push({ target, reason: '目标镜头不存在。' });
      continue;
    }
    if (target.kind === 'audio-clip') {
      if (!shot.audioClips.some((clip) => clip.id === target.clipId)) {
        skipped.push({ target, reason: '目标音频片段不存在。' });
        continue;
      }
      const set = clipTargetsByShot.get(target.shotId) ?? new Set<string>();
      set.add(target.clipId);
      clipTargetsByShot.set(target.shotId, set);
    } else {
      if (!shot.dialogues.some((dialogue) => dialogue.id === target.dialogueId)) {
        skipped.push({ target, reason: '目标对白不存在。' });
        continue;
      }
      const set = dialogueTargetsByShot.get(target.shotId) ?? new Set<string>();
      set.add(target.dialogueId);
      dialogueTargetsByShot.set(target.shotId, set);
    }
  }

  let changed = false;
  const nextShots = rawProject.shots.map((shot) => {
    const clipIds = clipTargetsByShot.get(shot.id);
    const dialogueIds = dialogueTargetsByShot.get(shot.id);
    if (!clipIds?.size && !dialogueIds?.size) return shot;

    // Collect audioClipIds owned by targeted dialogues so both preparedAudio and the linked audioClip swap cleanly.
    const dialogueLinkedClipIds = new Set<string>();
    let shotChanged = false;

    const nextDialogues = !dialogueIds?.size
      ? shot.dialogues
      : shot.dialogues.map((dialogue) => {
          if (!dialogueIds.has(dialogue.id)) return dialogue;
          if (dialogue.audioClipId) {
            dialogueLinkedClipIds.add(dialogue.audioClipId);
          }
          if (!dialogue.preparedAudio) {
            return dialogue;
          }
          if (dialogue.preparedAudio.assetId === replacementAssetId) {
            return dialogue;
          }
          const origStart = dialogue.preparedAudio.sourceStartMs;
          const origEnd = dialogue.preparedAudio.sourceEndMs;
          const adaptedEnd =
            newDurationMs !== undefined && newDurationMs > origStart
              ? Math.min(origEnd, newDurationMs)
              : origEnd;
          const adaptedStart = adaptedEnd > origStart ? origStart : 0;
          const finalEnd =
            adaptedEnd > adaptedStart
              ? adaptedEnd
              : Math.max(1, newDurationMs ?? origEnd - origStart);
          shotChanged = true;
          return {
            ...dialogue,
            preparedAudio: {
              assetId: replacementAssetId,
              sourceStartMs: adaptedStart,
              sourceEndMs: finalEnd,
            },
          };
        });

    const nextAudioClips = shot.audioClips.map((clip) => {
      const explicitClip = clipIds?.has(clip.id) ?? false;
      const viaDialogue = dialogueLinkedClipIds.has(clip.id);
      if (!explicitClip && !viaDialogue) return clip;
      if (clip.assetId === replacementAssetId) return clip;
      const adaptedOffsetMs =
        newDurationMs !== undefined && clip.offsetMs >= newDurationMs ? 0 : clip.offsetMs;
      const requestedSpan = clip.endMs - clip.startMs;
      const maxSpan =
        newDurationMs !== undefined ? Math.max(0, newDurationMs - adaptedOffsetMs) : requestedSpan;
      const adaptedEndMs =
        newDurationMs !== undefined && requestedSpan > maxSpan
          ? clip.startMs + maxSpan
          : clip.endMs;
      shotChanged = true;
      if (explicitClip) {
        applied.push({ shotId: shot.id, kind: 'audio-clip', clipId: clip.id });
      }
      return {
        ...clip,
        assetId: replacementAssetId,
        offsetMs: adaptedOffsetMs,
        endMs: adaptedEndMs,
      };
    });

    if (dialogueIds?.size) {
      for (const dialogueId of dialogueIds) {
        const prevD = shot.dialogues.find((d) => d.id === dialogueId);
        const nextD = nextDialogues.find((d) => d.id === dialogueId);
        const prevClip = prevD ? shot.audioClips.find((c) => c.id === prevD.audioClipId) : undefined;
        const nextClip = nextD ? nextAudioClips.find((c) => c.id === nextD.audioClipId) : undefined;
        if (
          prevD?.preparedAudio?.assetId !== nextD?.preparedAudio?.assetId ||
          prevClip?.assetId !== nextClip?.assetId
        ) {
          applied.push({ shotId: shot.id, kind: 'dialogue', dialogueId });
        }
      }
    }

    if (!shotChanged) return shot;
    changed = true;
    return {
      ...shot,
      dialogues: nextDialogues,
      audioClips: nextAudioClips,
    };
  });

  if (!changed) {
    return { project: rawProject, applied: [], skipped };
  }

  return {
    project: ProjectSchema.parse({
      ...rawProject,
      shots: nextShots,
      updatedAt: now().toISOString(),
    }),
    applied,
    skipped,
  };
}

export { layerService as batchEditLayerService };
