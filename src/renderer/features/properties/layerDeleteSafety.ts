import type { Layer, Shot } from '../../../domain';

export interface LayerDeleteImpact {
  readonly layer: Layer;
  readonly canDelete: boolean;
  readonly blockedReason: string | null;
  /** Layers whose static base `parentLayerId` points to this layer. */
  readonly baseParentChildren: readonly Layer[];
  /** Layers that reference this layer in dynamic `parentKeys`. */
  readonly dynamicParentChildren: readonly Layer[];
  /** Mask layers whose `maskTargets` includes this layer. */
  readonly maskConsumers: readonly Layer[];
  /** Target layers currently masked by this layer (when this layer is a mask). */
  readonly maskedTargets: readonly Layer[];
  readonly requiresConfirmation: boolean;
  readonly summary: string;
}

/**
 * Pure read-only inspection of real authored relationships affected by
 * `LayerService.deleteLayer`. Never mutates Project or invokes shot evaluators.
 */
export function analyzeLayerDeleteImpact(
  shot: Shot,
  layerId: string,
): LayerDeleteImpact | null {
  const layer = shot.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return null;

  if (shot.backgroundLayerId === layer.id) {
    return {
      layer,
      canDelete: false,
      blockedReason: '正式背景受到保护，不能直接删除。',
      baseParentChildren: [],
      dynamicParentChildren: [],
      maskConsumers: [],
      maskedTargets: [],
      requiresConfirmation: false,
      summary: '',
    };
  }
  if (layer.locked) {
    return {
      layer,
      canDelete: false,
      blockedReason: '请先解锁图层，再执行删除。',
      baseParentChildren: [],
      dynamicParentChildren: [],
      maskConsumers: [],
      maskedTargets: [],
      requiresConfirmation: false,
      summary: '',
    };
  }

  const baseParentChildren: Layer[] = [];
  const dynamicParentChildren: Layer[] = [];
  const maskConsumers: Layer[] = [];
  const layerById = new Map(shot.layers.map((candidate) => [candidate.id, candidate]));

  for (const candidate of shot.layers) {
    if (candidate.id === layer.id) continue;
    if (candidate.parentLayerId === layer.id) {
      baseParentChildren.push(candidate);
    }
    if (candidate.parentKeys?.some((key) => key.parentLayerId === layer.id)) {
      dynamicParentChildren.push(candidate);
    }
    if (candidate.maskTargets?.includes(layer.id)) {
      maskConsumers.push(candidate);
    }
  }

  const maskedTargets = (layer.maskTargets ?? [])
    .map((targetId) => layerById.get(targetId))
    .filter((target): target is Layer => Boolean(target));

  const reasons: string[] = [];
  if (baseParentChildren.length > 0) {
    reasons.push(`${baseParentChildren.length} 个子图层将解除基础父级（保留姿态，不会删除子图层）`);
  }
  if (dynamicParentChildren.length > 0) {
    reasons.push(`${dynamicParentChildren.length} 个图层的动态交接段将冻结姿态`);
  }
  if (maskConsumers.length > 0) {
    reasons.push(`${maskConsumers.length} 个遮罩图层将移除对该图层的遮罩引用`);
  }
  if (maskedTargets.length > 0) {
    reasons.push(`将解除对 ${maskedTargets.length} 个目标图层的遮罩效果`);
  }

  const requiresConfirmation = reasons.length > 0;
  const summary = requiresConfirmation
    ? `删除“${layer.name}”会影响关联关系：${reasons.join('；')}。不会删除素材文件，可撤销。`
    : '';

  return {
    layer,
    canDelete: true,
    blockedReason: null,
    baseParentChildren,
    dynamicParentChildren,
    maskConsumers,
    maskedTargets,
    requiresConfirmation,
    summary,
  };
}

function sameLayerIds(left: readonly Layer[], right: readonly Layer[]): boolean {
  if (left.length !== right.length) return false;
  const leftIds = left.map((l) => l.id).sort();
  const rightIds = right.map((l) => l.id).sort();
  return leftIds.every((id, index) => id === rightIds[index]);
}

/**
 * Compares two delete-impact snapshots to detect whether authored parent/mask
 * relationships changed while a confirmation prompt was open.
 */
export function sameLayerDeleteImpact(
  left: Pick<
    LayerDeleteImpact,
    | 'canDelete'
    | 'requiresConfirmation'
    | 'baseParentChildren'
    | 'dynamicParentChildren'
    | 'maskConsumers'
    | 'maskedTargets'
  >,
  right: Pick<
    LayerDeleteImpact,
    | 'canDelete'
    | 'requiresConfirmation'
    | 'baseParentChildren'
    | 'dynamicParentChildren'
    | 'maskConsumers'
    | 'maskedTargets'
  >,
): boolean {
  return (
    left.canDelete === right.canDelete &&
    left.requiresConfirmation === right.requiresConfirmation &&
    sameLayerIds(left.baseParentChildren, right.baseParentChildren) &&
    sameLayerIds(left.dynamicParentChildren, right.dynamicParentChildren) &&
    sameLayerIds(left.maskConsumers, right.maskConsumers) &&
    sameLayerIds(left.maskedTargets, right.maskedTargets)
  );
}

export interface BatchLayerDeleteImpact {
  readonly editableLayers: readonly Layer[];
  readonly canDelete: boolean;
  readonly requiresConfirmation: boolean;
  readonly baseParentChildren: readonly Layer[];
  readonly dynamicParentChildren: readonly Layer[];
  readonly maskConsumers: readonly Layer[];
  readonly maskedTargets: readonly Layer[];
  readonly summary: string;
}

/**
 * Pure read-only impact analysis for retained batch delete entry points.
 * Counts only surviving layers outside the delete set that reference any
 * layer being deleted.
 */
export function analyzeBatchLayerDeleteImpact(
  shot: Shot,
  layerIds: readonly string[],
): BatchLayerDeleteImpact {
  const requestedSet = new Set(layerIds);
  const editableLayers = shot.layers.filter(
    (layer) =>
      requestedSet.has(layer.id) &&
      layer.id !== shot.backgroundLayerId &&
      !layer.locked,
  );
  const deletingIds = new Set(editableLayers.map((layer) => layer.id));
  const baseParentChildren: Layer[] = [];
  const dynamicParentChildren: Layer[] = [];
  const maskConsumers: Layer[] = [];
  const maskedTargetsMap = new Map<string, Layer>();
  const layerById = new Map(shot.layers.map((layer) => [layer.id, layer]));

  for (const candidate of shot.layers) {
    if (deletingIds.has(candidate.id)) {
      for (const targetId of candidate.maskTargets ?? []) {
        if (!deletingIds.has(targetId)) {
          const target = layerById.get(targetId);
          if (target) maskedTargetsMap.set(target.id, target);
        }
      }
      continue;
    }
    if (candidate.parentLayerId && deletingIds.has(candidate.parentLayerId)) {
      baseParentChildren.push(candidate);
    }
    if (candidate.parentKeys?.some((key) => key.parentLayerId && deletingIds.has(key.parentLayerId))) {
      dynamicParentChildren.push(candidate);
    }
    if (candidate.maskTargets?.some((targetId) => deletingIds.has(targetId))) {
      maskConsumers.push(candidate);
    }
  }

  const maskedTargets = Array.from(maskedTargetsMap.values());
  const reasons: string[] = [];
  if (baseParentChildren.length > 0) {
    reasons.push(`${baseParentChildren.length} 个子图层将解除基础父级（保留姿态，不会删除子图层）`);
  }
  if (dynamicParentChildren.length > 0) {
    reasons.push(`${dynamicParentChildren.length} 个图层的动态交接段将冻结姿态`);
  }
  if (maskConsumers.length > 0) {
    reasons.push(`${maskConsumers.length} 个遮罩图层将移除失效遮罩引用`);
  }
  if (maskedTargets.length > 0) {
    reasons.push(`将解除对 ${maskedTargets.length} 个目标图层的遮罩效果`);
  }

  const names = editableLayers.map(({ name }) => name).join('、');
  const impactNote =
    reasons.length > 0 ? ` 关联影响：${reasons.join('；')}。不会删除素材文件，可撤销。` : '';

  return {
    editableLayers,
    canDelete: editableLayers.length > 0,
    requiresConfirmation: editableLayers.length > 0,
    baseParentChildren,
    dynamicParentChildren,
    maskConsumers,
    maskedTargets,
    summary: `将从当前镜头移除 ${names}。${impactNote}`,
  };
}
