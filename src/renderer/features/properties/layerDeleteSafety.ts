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
