import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../shared/affine-matrix';
import {
  buildLayerAttachmentTargetLookup,
  resolveLayerAttachmentLocalMatrix,
  type LayerAttachmentTargetLookup,
} from './layer-attachment';
import { resolveCharacterActionRenderTransform } from './selectors/visualParts';
import { evaluateAnimationTrackAtTime } from './evaluate-animation-core';
import type { EvaluatedLayer } from './evaluate-shot-at-time';
import type {
  Layer,
  LayerParentAttachment,
  LayerParentKey,
  LayerParentKeyDepthMode,
  LayerSpaceMatrix,
  Project,
  Shot,
} from './models';
import { composeAffineMatrix } from './models/flaGraphicTimeline';

export interface ActiveLayerParentBinding {
  readonly source: 'base' | 'key';
  readonly keyTimeMs?: number;
  readonly key?: LayerParentKey;
  readonly parentLayerId: string | undefined;
  readonly parentAttachment: LayerParentAttachment | undefined;
  readonly parentSpaceOffset: LayerSpaceMatrix | undefined;
  readonly depthMode: LayerParentKeyDepthMode | undefined;
  readonly keyDepth: number | undefined;
  readonly cameraSpace: 'world' | 'screen' | undefined;
}

interface ParentBindingInterval {
  fromMs: number;
  beforeMs: number;
}

export function resolveLayerParentBindingAtTime(layer: Layer, timeMs: number): ActiveLayerParentBinding {
  return resolveActiveBinding(layer, timeMs);
}

function resolveActiveBinding(
  layer: Layer, timeMs: number, interval?: ParentBindingInterval,
): ActiveLayerParentBinding {
  const keys = layer.parentKeys;
  if (keys?.length) {
    let active: LayerParentKey | undefined;
    for (const key of keys) {
      if (key.timeMs <= timeMs) {
        active = key;
        if (interval) interval.fromMs = Math.max(interval.fromMs, key.timeMs);
      } else {
        if (interval) interval.beforeMs = Math.min(interval.beforeMs, key.timeMs);
        break;
      }
    }
    if (active) {
      return {
        source: 'key',
        keyTimeMs: active.timeMs,
        key: active,
        parentLayerId: active.parentLayerId ?? undefined,
        parentAttachment: active.parentLayerId ? active.parentAttachment : undefined,
        parentSpaceOffset: active.parentSpaceOffset,
        depthMode: active.depthMode,
        keyDepth: active.depth,
        cameraSpace: active.cameraSpace,
      };
    }
  }
  return {
    source: 'base',
    parentLayerId: layer.parentLayerId,
    parentAttachment: layer.parentAttachment,
    parentSpaceOffset: layer.parentSpaceOffset,
    depthMode: undefined,
    keyDepth: undefined,
    cameraSpace: layer.cameraSpace,
  };
}

export function layerPoseMatrix(layer: Pick<EvaluatedLayer, 'x' | 'y' | 'flipX' | 'rotationDeg' | 'scaleX' | 'scaleY'>): AffineMatrix2D {
  return composeAffineMatrix({
    tx: layer.x, ty: layer.y, rotationDeg: layer.rotationDeg % 360,
    scaleX: layer.flipX ? -layer.scaleX : layer.scaleX, scaleY: layer.scaleY,
  });
}

function parentCycleSampleTimes(shot: Shot, startTimeMs: number, endTimeMs: number): number[] {
  const times = new Set<number>([startTimeMs]);
  for (const layer of shot.layers) {
    for (const key of layer.parentKeys ?? []) {
      if (key.timeMs >= startTimeMs && key.timeMs < endTimeMs) {
        times.add(key.timeMs);
      }
    }
  }
  return [...times].sort((left, right) => left - right);
}

function repeatedParentId(byId: ReadonlyMap<string, Layer>, childId: string, parentId: string, timeMs: number): string | undefined {
  const seen = new Set([childId]);
  let currentId: string | undefined = parentId;
  while (currentId) {
    if (seen.has(currentId)) return currentId;
    seen.add(currentId);
    const layer = byId.get(currentId);
    currentId = layer && resolveLayerParentBindingAtTime(layer, timeMs).parentLayerId;
  }
  return undefined;
}

export function parentKeyEditCreatesCycle(
  shot: Shot,
  child: Layer,
  candidate: Layer,
  ranges: ReadonlyArray<{ startMs: number; endMs: number }>,
): boolean {
  const byId = new Map(shot.layers.map((layer) => [layer.id, layer]));
  return ranges.some(({ startMs, endMs }) => parentCycleSampleTimes(shot, startMs, endMs).some((timeMs) => {
    const previous = resolveLayerParentBindingAtTime(child, timeMs).parentLayerId;
    const next = resolveLayerParentBindingAtTime(candidate, timeMs).parentLayerId;
    // Every new cycle must contain the one changed edge. Existing cycles farther up the chain are unrelated.
    return next !== undefined && next !== previous && repeatedParentId(byId, child.id, next, timeMs) === child.id;
  }));
}

export function validLayerParentTargets(
  shot: Shot,
  childId: string,
  timeMs?: number,
  endTimeMs?: number,
): Layer[] {
  const byId = new Map(shot.layers.map((layer) => [layer.id, layer]));
  const child = byId.get(childId);
  const rangeStart = timeMs ?? 0;
  const rangeEnd = endTimeMs ?? (timeMs === undefined ? (child?.parentKeys?.[0]?.timeMs ?? Infinity) : Infinity);
  const sampleTimes = parentCycleSampleTimes(shot, rangeStart, rangeEnd);
  return shot.layers.filter((candidate) => {
    if (candidate.id === childId) return false;
    return sampleTimes.every((sampleTime) => repeatedParentId(byId, childId, candidate.id, sampleTime) === undefined);
  });
}

export function batchBaseParentEditCreatesCycle(
  shot: Shot,
  childIds: readonly string[],
  parentId: string,
): boolean {
  const selectedSet = new Set(childIds);
  if (selectedSet.has(parentId)) return true;
  const candidateLayers = shot.layers.map((layer) =>
    selectedSet.has(layer.id) ? { ...layer, parentLayerId: parentId } : layer,
  );
  const candidateShot: Shot = { ...shot, layers: candidateLayers };
  const candidateById = new Map(candidateLayers.map((layer) => [layer.id, layer]));
  for (const childId of selectedSet) {
    const child = candidateById.get(childId);
    if (!child) continue;
    const baseEndMs = child.parentKeys?.[0]?.timeMs ?? Infinity;
    const sampleTimes = parentCycleSampleTimes(candidateShot, 0, baseEndMs);
    if (sampleTimes.some((sampleTime) => repeatedParentId(candidateById, childId, parentId, sampleTime) !== undefined)) {
      return true;
    }
  }
  return false;
}

export function validBatchLayerParentTargets(
  shot: Shot,
  childIds: readonly string[],
): Layer[] {
  const selectedSet = new Set(childIds);
  if (selectedSet.size === 0) return [];
  return shot.layers.filter((candidate) =>
    !selectedSet.has(candidate.id) && !batchBaseParentEditCreatesCycle(shot, childIds, candidate.id),
  );
}

export function hasLayerWorldSpace(shot: Shot): boolean {
  return shot.layers.some(layer =>
    layer.parentLayerId || layer.parentSpaceOffset || layer.parentKeys?.length ||
    layer.depth !== undefined || layer.depthKeys || layer.cameraSpace,
  );
}

interface ActiveLayerParentScope {
  readonly authored: ReadonlyMap<string, Layer>;
  readonly bindings: ReadonlyMap<string, ActiveLayerParentBinding>;
}

/**
 * Resolve the currently active ancestor closure for a read-only object query.
 * An unknown parent or cycle falls back to the full scene's existing recovery
 * semantics. Membership follows this exact Shot revision and authoring time.
 */
export function resolveActiveLayerParentScope(
  layersById: ReadonlyMap<string, Layer>, root: Layer, timeMs: number,
): ActiveLayerParentScope | undefined {
  const authored = new Map<string, Layer>();
  const bindings = new Map<string, ActiveLayerParentBinding>();
  let layer = root;
  for (;;) {
    if (authored.has(layer.id)) return undefined;
    const binding = resolveLayerParentBindingAtTime(layer, timeMs);
    authored.set(layer.id, layer);
    bindings.set(layer.id, binding);
    if (!binding.parentLayerId) return { authored, bindings };
    const parent = layersById.get(binding.parentLayerId);
    if (!parent) return undefined;
    layer = parent;
  }
}

const preparedParentScopes = new WeakMap<ReadonlyMap<string, Layer>, {
  readonly interval: ParentBindingInterval;
  readonly scope: ActiveLayerParentScope;
}>();

/**
 * Reuse active binding topology between parent keys on an immutable
 * PreparedShot layer index. Local poses, attachment targets, continuously
 * keyed depths and lock results still evaluate at the current author time.
 * Live/mutable non-prepared callers continue to resolve bindings on demand.
 */
export function resolvePreparedParentScope(
  authored: ReadonlyMap<string, Layer>, timeMs: number,
): ActiveLayerParentScope | undefined {
  if (!Number.isFinite(timeMs)) return undefined;
  const previous = preparedParentScopes.get(authored);
  if (previous && timeMs >= previous.interval.fromMs && timeMs < previous.interval.beforeMs) {
    return previous.scope;
  }
  const interval = { fromMs: -Infinity, beforeMs: Infinity };
  const bindings = new Map<string, ActiveLayerParentBinding>();
  for (const layer of authored.values()) bindings.set(layer.id, resolveActiveBinding(layer, timeMs, interval));
  const scope = { authored, bindings };
  preparedParentScopes.set(authored, { interval, scope });
  return scope;
}

// An exact active key interval owns the partition; it never owns solved poses.
const constraintGroupsByScope = new WeakMap<ActiveLayerParentScope, ReadonlyMap<string, ActiveLayerParentScope> | null>();

export function resolvePreparedConstraintGroups(
  authored: ReadonlyMap<string, Layer>, timeMs: number,
): ReadonlyMap<string, ActiveLayerParentScope> | undefined {
  const scope = resolvePreparedParentScope(authored, timeMs);
  if (!scope) return undefined;
  const previous = constraintGroupsByScope.get(scope);
  if (previous !== undefined) return previous ?? undefined;
  const roots = new Map<string, string>();
  const sizes = new Map<string, number>();
  const find = (id: string): string => {
    let root = id;
    while (roots.has(root)) root = roots.get(root)!;
    while (id !== root) {
      const parent = roots.get(id)!;
      roots.set(id, root);
      id = parent;
    }
    return root;
  };
  for (const [id, binding] of scope.bindings) {
    const parent = binding.parentLayerId;
    if (!parent) continue;
    let a = find(id), b = find(parent);
    if (!authored.has(parent) || a === b) {
      constraintGroupsByScope.set(scope, null);
      return undefined;
    }
    const size = (sizes.get(a) ?? 1) + (sizes.get(b) ?? 1);
    if ((sizes.get(a) ?? 1) > (sizes.get(b) ?? 1)) [a, b] = [b, a];
    roots.set(a, b);
    sizes.set(b, size);
  }
  const byRoot = new Map<string, { authored: Map<string, Layer>; bindings: Map<string, ActiveLayerParentBinding> }>();
  const result = new Map<string, ActiveLayerParentScope>();
  for (const [id, layer] of authored) {
    const root = find(id);
    let group = byRoot.get(root);
    if (!group) {
      group = { authored: new Map(), bindings: new Map() };
      byRoot.set(root, group);
    }
    group.authored.set(id, layer);
    group.bindings.set(id, scope.bindings.get(id)!);
    result.set(id, group);
  }
  constraintGroupsByScope.set(scope, result);
  return result;
}

export function applyLayerParenting(
  project: Project, shot: Shot, layers: EvaluatedLayer[], timeMs: number,
  scope?: ActiveLayerParentScope,
): EvaluatedLayer[] {
  if (!scope && !hasLayerWorldSpace(shot)) return layers;
  const evaluated = new Map(layers.map((layer) => [layer.id, layer]));
  const usingAttachmentFallback = new Set<string>();
  // Per-invocation, per-owner-Layer-instance attachment lookup (no cross-frame cache).
  const attachmentLookups = new Map<string, LayerAttachmentTargetLookup>();
  const authored = scope?.authored ?? new Map(shot.layers.map((layer) => [layer.id, layer]));
  const bindings = scope?.bindings ?? new Map(shot.layers.map((layer) => [layer.id, resolveLayerParentBindingAtTime(layer, timeMs)]));
  const local = new Map(layers.map((layer) => [layer.id, layerPoseMatrix(layer)]));
  const depths = new Map<string, number>();
  const cameraSpaces = new Map<string, 'world' | 'screen'>();
  const spaces = new Map<string, AffineMatrix2D>();
  const world = new Map<string, AffineMatrix2D>();
  const invalidEdges = new Set<string>();
  const unavailable = new Set<string>();

  for (const { id } of layers) {
    const chain: string[] = [];
    const path = new Map<string, number>();
    let current: string | undefined = id;
    while (current && local.has(current) && !world.has(current)) {
      const cycleStart = path.get(current);
      if (cycleStart !== undefined) {
        chain.slice(cycleStart).forEach((entry) => invalidEdges.add(entry));
        break;
      }
      path.set(current, chain.length);
      chain.push(current);
      current = bindings.get(current)?.parentLayerId;
    }
    for (const entry of chain.reverse()) {
      const layer = authored.get(entry);
      const binding = bindings.get(entry);
      const parentId = invalidEdges.has(entry) ? undefined : binding?.parentLayerId;
      const parent = parentId ? world.get(parentId) : undefined;
      let depth: number | undefined;
      if (layer?.depthKeys?.length) {
        depth = evaluateAnimationTrackAtTime({ keys: layer.depthKeys }, timeMs);
      } else if (binding?.source === 'key') {
        if (binding.depthMode === 'preserve') {
          depth = binding.keyDepth ?? layer?.depth;
        } else if (binding.depthMode === 'inherit' && parentId) {
          depth = depths.get(parentId) ?? (layer?.depth !== undefined ? 0 : undefined);
        } else if (parentId) {
          depth = layer?.depth ?? depths.get(parentId);
        } else {
          depth = binding.keyDepth ?? layer?.depth;
        }
      } else {
        depth = layer?.depth ?? (parentId ? depths.get(parentId) : undefined);
      }
      const cameraSpace = parentId && parent
        ? cameraSpaces.get(parentId)
        : (binding?.cameraSpace ?? layer?.cameraSpace);
      if (depth !== undefined) depths.set(entry, depth);
      if (cameraSpace !== undefined) cameraSpaces.set(entry, cameraSpace);
      let targetWorld = parent;
      if (parent && parentId && binding?.parentAttachment) {
        const owner = authored.get(parentId)!;
        const ownerPose = evaluated.get(parentId)!;
        const targetLocal = resolveLayerAttachmentLocalMatrix(
          project,
          owner,
          ownerPose,
          binding.parentAttachment.target,
          () => {
            let lookup = attachmentLookups.get(parentId);
            if (!lookup) {
              lookup = buildLayerAttachmentTargetLookup(project, owner, ownerPose);
              attachmentLookups.set(parentId, lookup);
            }
            return lookup;
          },
        );
        if (!targetLocal) usingAttachmentFallback.add(entry);
        targetWorld = layerAttachmentWorldMatrix(
          ownerPose, targetLocal ?? binding.parentAttachment.ownerLocalFallback, spaces.get(parentId),
        );
      }
      const offset = binding?.parentSpaceOffset;
      const space = targetWorld && offset ? multiplyAffineMatrices(targetWorld, offset) : targetWorld ?? offset;
      const pose = local.get(entry)!;
      const posed = space && multiplyAffineMatrices(space, pose);
      if (parentId && unavailable.has(parentId)) unavailable.add(entry);
      if (!unavailable.has(entry) && space && posed && invertAffineMatrix(space) && Object.values(posed).every(Number.isFinite)) {
        spaces.set(entry, space);
        world.set(entry, posed);
      } else {
        if (space) unavailable.add(entry);
        world.set(entry, pose);
      }
    }
  }
  return layers.map((layer) => {
    const effectiveDepth = depths.get(layer.id);
    const effectiveCameraSpace = cameraSpaces.get(layer.id);
    const parentSpace = spaces.get(layer.id);
    return {
      ...layer,
      parentSpace: undefined,
      parentSpaceUnavailable: undefined,
      parentAttachmentFallback: usingAttachmentFallback.has(layer.id) || undefined,
      ...(effectiveDepth !== undefined ? { effectiveDepth } : {}),
      ...(effectiveCameraSpace ? { effectiveCameraSpace } : {}),
      ...(unavailable.has(layer.id) ? { parentSpaceUnavailable: true } : {}),
      ...(parentSpace ? { parentSpace } : {}),
    };
  });
}

export function layerAttachmentWorldMatrix(
  owner: EvaluatedLayer, targetLocal: AffineMatrix2D, ownerSpace: AffineMatrix2D | undefined,
): AffineMatrix2D {
  const ownerLocal = layerPoseMatrix(resolveCharacterActionRenderTransform(owner));
  const targetInParent = multiplyAffineMatrices(ownerLocal, targetLocal);
  return ownerSpace ? multiplyAffineMatrices(ownerSpace, targetInParent) : targetInParent;
}

export function evaluatedLayerWorldMatrix(layer: EvaluatedLayer): AffineMatrix2D {
  const pose = layerPoseMatrix(layer);
  return layer.parentSpace ? multiplyAffineMatrices(layer.parentSpace, pose) : pose;
}
