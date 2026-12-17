import type { Layer, Project, Shot } from '../models';

export type OperationScope =
  | { readonly kind: 'current-shot'; readonly shotId: string }
  | { readonly kind: 'selected-shots'; readonly shotIds: readonly string[] }
  | { readonly kind: 'project' };

export interface ScopedLayerAddress {
  readonly shotId: string;
  readonly layerId: string;
}

export type SemanticSelectionKind =
  | 'same-source'
  | 'same-character'
  | 'same-kind'
  | 'children'
  | 'descendants'
  | 'parent'
  | 'parent-chain'
  | 'linked-shared-scene'
  | 'invert';

export type ParentRelationMode = 'static' | 'effective-at-time';

export interface SemanticSelectionOptions {
  readonly parentMode?: ParentRelationMode;
  readonly timeMs?: number;
  readonly includeBackground?: boolean;
}

export interface ScopedLayerSkippedReason {
  readonly shotId: string;
  readonly layerId: string;
  readonly reason: string;
}

export interface ScopedLayerTargetPlan {
  readonly scope: OperationScope;
  readonly projectId: string;
  readonly projectInstanceId?: number | null;
  readonly baseRevision?: number;
  readonly commandKind?: string;
  readonly targets: readonly ScopedLayerAddress[];
  readonly eligibleTargets: readonly ScopedLayerAddress[];
  readonly skippedLocked: readonly ScopedLayerAddress[];
  readonly skippedBackground: readonly ScopedLayerAddress[];
  readonly skippedIncompatible: readonly ScopedLayerSkippedReason[];
  readonly shotCount: number;
}

export interface CollectScopedLayerTargetsOptions {
  readonly scope: OperationScope;
  readonly projectInstanceId?: number | null;
  readonly baseRevision?: number;
  readonly commandKind?: string;
  readonly seedTargets?: readonly ScopedLayerAddress[];
  readonly semantic?: SemanticSelectionKind;
  readonly sourceKey?: string;
  readonly characterId?: string;
  readonly sourceKind?: Layer['source']['kind'];
  readonly sharedSceneId?: string;
  readonly sharedMemberId?: string;
  readonly parentMode?: ParentRelationMode;
  readonly timeMs?: number;
  readonly includeLocked?: boolean;
  readonly includeBackground?: boolean;
  /** Return a non-null human-readable reason string if a target is incompatible with the command. */
  readonly checkCompatibility?: (shot: Shot, layer: Layer) => string | null;
}

export interface ScopedTargetPlanValidationContext {
  readonly projectInstanceId?: number | null;
  readonly currentRevision?: number;
  readonly expectedCommandKind?: string;
}

export type ScopedTargetPlanValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * R001 (Q12): Validates that a pre-collected cross-shot target plan still
 * matches the live project identity, instance, revision, and command kind
 * before any commit executes, preventing stale/cross-project mutations.
 */
export function validateScopedTargetPlanFreshness(
  plan: ScopedLayerTargetPlan,
  currentProject: Project,
  context: ScopedTargetPlanValidationContext = {},
): ScopedTargetPlanValidationResult {
  if (plan.projectId !== currentProject.id) {
    return { ok: false, reason: '目标计划所属工程已切换，请重新生成作用范围预览。' };
  }
  if (
    plan.projectInstanceId !== undefined &&
    context.projectInstanceId !== undefined &&
    plan.projectInstanceId !== context.projectInstanceId
  ) {
    return { ok: false, reason: '当前工程会话实例已变更，跨镜头目标计划已过期。' };
  }
  if (
    plan.baseRevision !== undefined &&
    context.currentRevision !== undefined &&
    plan.baseRevision !== context.currentRevision
  ) {
    return { ok: false, reason: '工程在预览后发生修改，跨镜头目标计划已过期，请重新确认。' };
  }
  if (
    plan.commandKind !== undefined &&
    context.expectedCommandKind !== undefined &&
    plan.commandKind !== context.expectedCommandKind
  ) {
    return { ok: false, reason: '目标计划与当前执行命令不匹配。' };
  }
  for (const addr of plan.eligibleTargets) {
    const shot = currentProject.shots.find((candidate) => candidate.id === addr.shotId);
    if (!shot || !shot.layers.some((layer) => layer.id === addr.layerId)) {
      return { ok: false, reason: '目标计划中的部分镜头或图层已不存在，请重新选择范围。' };
    }
  }
  return { ok: true };
}

export interface StageSelectionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MarqueeLayerBoundsCandidate {
  readonly layerId: string;
  readonly isBackground: boolean;
  readonly visible: boolean;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * Computes the exact formal identity key for a Layer's underlying source.
 * Never guesses by display name.
 */
export function layerSourceIdentityKey(layer: Pick<Layer, 'source'>): string {
  switch (layer.source.kind) {
    case 'asset':
      return `asset:${layer.source.assetId}`;
    case 'character':
      return `character:${layer.source.characterId}`;
    case 'animation':
      return `animation:${layer.source.animationId}`;
    case 'video':
      return `video:${layer.source.assetId}`;
    case 'composition':
      return `composition:${layer.source.compositionId}`;
    case 'control':
      return 'control';
    case 'particle':
      return 'particle';
  }
}

/**
 * Resolves either the static base parentLayerId or the effective parentLayerId
 * at a specific shot time (respecting sorted `parentKeys`).
 */
export function resolveLayerParentByMode(
  layer: Pick<Layer, 'parentLayerId' | 'parentKeys'>,
  parentMode: ParentRelationMode = 'static',
  timeMs = 0,
): string | null {
  if (parentMode === 'static' || !layer.parentKeys || layer.parentKeys.length === 0) {
    return layer.parentLayerId ?? null;
  }
  const sorted = [...layer.parentKeys].sort((left, right) => left.timeMs - right.timeMs);
  let effective: string | null = layer.parentLayerId ?? null;
  for (const key of sorted) {
    if (key.timeMs <= timeMs) {
      effective = key.parentLayerId;
    } else {
      break;
    }
  }
  return effective;
}

/**
 * Resolves semantic selection layer IDs inside a single Shot based strictly on
 * formal IDs, source kinds, parent relationships, and shared-scene links.
 */
export function resolveSemanticLayerIdsInShot(
  shot: Shot,
  seedLayerIds: readonly string[],
  kind: SemanticSelectionKind,
  options: SemanticSelectionOptions = {},
): string[] {
  const {
    parentMode = 'static',
    timeMs = 0,
    includeBackground = false,
  } = options;

  const allowedLayers = shot.layers.filter(
    (layer) => includeBackground || layer.id !== shot.backgroundLayerId,
  );
  const allowedById = new Map(allowedLayers.map((layer) => [layer.id, layer]));
  const seedLayers = seedLayerIds
    .map((id) => shot.layers.find((layer) => layer.id === id))
    .filter((layer): layer is Layer => layer !== undefined);

  if (kind === 'invert') {
    const seedSet = new Set(seedLayerIds);
    return allowedLayers
      .filter((layer) => !seedSet.has(layer.id))
      .map((layer) => layer.id);
  }

  if (seedLayers.length === 0) return [];

  if (kind === 'same-source') {
    const keys = new Set(seedLayers.map((layer) => layerSourceIdentityKey(layer)));
    return allowedLayers
      .filter((layer) => keys.has(layerSourceIdentityKey(layer)))
      .map((layer) => layer.id);
  }

  if (kind === 'same-character') {
    const characterIds = new Set(
      seedLayers
        .map((layer) => (layer.source.kind === 'character' ? layer.source.characterId : null))
        .filter((id): id is string => id !== null),
    );
    if (characterIds.size === 0) return [];
    return allowedLayers
      .filter(
        (layer) =>
          layer.source.kind === 'character' && characterIds.has(layer.source.characterId),
      )
      .map((layer) => layer.id);
  }

  if (kind === 'same-kind') {
    const kinds = new Set(seedLayers.map((layer) => layer.source.kind));
    return allowedLayers
      .filter((layer) => kinds.has(layer.source.kind))
      .map((layer) => layer.id);
  }

  if (kind === 'children' || kind === 'descendants') {
    const parentByChild = new Map<string, string | null>();
    for (const layer of allowedLayers) {
      parentByChild.set(layer.id, resolveLayerParentByMode(layer, parentMode, timeMs));
    }
    const frontier = new Set(seedLayers.map((layer) => layer.id));
    const collected = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const layer of allowedLayers) {
        if (collected.has(layer.id)) continue;
        const parentId = parentByChild.get(layer.id) ?? null;
        if (parentId && frontier.has(parentId)) {
          collected.add(layer.id);
          if (kind === 'descendants') {
            frontier.add(layer.id);
            changed = true;
          }
        }
      }
      if (kind === 'children') break;
    }
    return allowedLayers
      .filter((layer) => collected.has(layer.id))
      .map((layer) => layer.id);
  }

  if (kind === 'parent' || kind === 'parent-chain') {
    const collected = new Set<string>();
    for (const seed of seedLayers) {
      const visited = new Set<string>([seed.id]);
      let current: Layer | undefined = seed;
      while (current) {
        const parentId = resolveLayerParentByMode(current, parentMode, timeMs);
        if (!parentId || visited.has(parentId)) break;
        visited.add(parentId);
        const parentLayer = allowedById.get(parentId);
        if (!parentLayer) break;
        collected.add(parentLayer.id);
        if (kind === 'parent') break;
        current = parentLayer;
      }
    }
    return allowedLayers
      .filter((layer) => collected.has(layer.id))
      .map((layer) => layer.id);
  }

  if (kind === 'linked-shared-scene') {
    const linkedIds = new Set<string>();
    const shotWithLink = shot as Shot & {
      sharedSceneLink?: {
        sharedSceneId: string;
        memberLayerIds?: Readonly<Record<string, string>>;
      };
    };
    const memberLayerIds = shotWithLink.sharedSceneLink?.memberLayerIds;
    if (memberLayerIds) {
      const linkedSet = new Set(Object.values(memberLayerIds));
      const hasLinkedSeed = seedLayers.some((layer) => linkedSet.has(layer.id));
      if (hasLinkedSeed) {
        for (const id of linkedSet) {
          if (allowedById.has(id)) linkedIds.add(id);
        }
      }
    }
    return allowedLayers
      .filter((layer) => linkedIds.has(layer.id))
      .map((layer) => layer.id);
  }

  return [];
}

/**
 * Resolves explicit shots belonging to an OperationScope without implicitly
 * pulling the entire project into ordinary single-shot UI selection.
 */
export function resolveScopedShots(project: Project, scope: OperationScope): Shot[] {
  if (scope.kind === 'project') return [...project.shots];
  if (scope.kind === 'current-shot') {
    const found = project.shots.find((shot) => shot.id === scope.shotId);
    return found ? [found] : [];
  }
  const idSet = new Set(scope.shotIds);
  return project.shots.filter((shot) => idSet.has(shot.id));
}

/**
 * Collects explicit `{ shotId, layerId }` targets across a user-authorized scope
 * (current shot, selected shots, or whole project) and classifies command
 * eligibility (locked, background, incompatible) cleanly before execution.
 */
export function collectScopedLayerTargets(
  project: Project,
  options: CollectScopedLayerTargetsOptions,
): ScopedLayerTargetPlan {
  const {
    scope,
    seedTargets = [],
    semantic,
    sourceKey,
    characterId,
    sourceKind,
    sharedSceneId,
    sharedMemberId,
    parentMode = 'static',
    timeMs = 0,
    includeLocked = false,
    includeBackground = false,
    checkCompatibility,
  } = options;

  const shots = resolveScopedShots(project, scope);
  const rawTargets: ScopedLayerAddress[] = [];
  const seenKeys = new Set<string>();

  const pushTarget = (shotId: string, layerId: string): void => {
    const key = `${shotId}::${layerId}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    rawTargets.push({ shotId, layerId });
  };

  // Resolve seed layers from project so cross-shot semantic selection (e.g. same-source
  // or same-character from a single seed in Shot 1 across Shots 1..N) works cleanly.
  const seedLayers: Layer[] = [];
  for (const addr of seedTargets) {
    const seedShot = project.shots.find((candidate) => candidate.id === addr.shotId);
    const seedLayer = seedShot?.layers.find((candidate) => candidate.id === addr.layerId);
    if (seedLayer) seedLayers.push(seedLayer);
  }

  const effectiveSourceKeys = new Set<string>();
  if (sourceKey) effectiveSourceKeys.add(sourceKey);
  if (semantic === 'same-source') {
    for (const seed of seedLayers) effectiveSourceKeys.add(layerSourceIdentityKey(seed));
  }

  const effectiveCharacterIds = new Set<string>();
  if (characterId) effectiveCharacterIds.add(characterId);
  if (semantic === 'same-character') {
    for (const seed of seedLayers) {
      if (seed.source.kind === 'character') effectiveCharacterIds.add(seed.source.characterId);
    }
  }

  const effectiveSourceKinds = new Set<Layer['source']['kind']>();
  if (sourceKind) effectiveSourceKinds.add(sourceKind);
  if (semantic === 'same-kind') {
    for (const seed of seedLayers) effectiveSourceKinds.add(seed.source.kind);
  }

  for (const shot of shots) {
    if (
      semantic === 'children' ||
      semantic === 'descendants' ||
      semantic === 'parent' ||
      semantic === 'parent-chain' ||
      semantic === 'invert' ||
      semantic === 'linked-shared-scene'
    ) {
      const shotSeedIds = seedTargets
        .filter((addr) => addr.shotId === shot.id)
        .map((addr) => addr.layerId);
      const matched = resolveSemanticLayerIdsInShot(shot, shotSeedIds, semantic, {
        parentMode,
        timeMs,
        includeBackground,
      });
      for (const layerId of matched) pushTarget(shot.id, layerId);
      continue;
    }

    if (
      effectiveSourceKeys.size > 0 ||
      effectiveCharacterIds.size > 0 ||
      effectiveSourceKinds.size > 0 ||
      sharedSceneId !== undefined ||
      sharedMemberId !== undefined
    ) {
      const shotWithLink = shot as Shot & {
        sharedSceneLink?: {
          sharedSceneId: string;
          memberLayerIds?: Readonly<Record<string, string>>;
        };
      };
      for (const layer of shot.layers) {
        if (!includeBackground && layer.id === shot.backgroundLayerId) continue;
        let matched = true;
        if (effectiveSourceKeys.size > 0 && !effectiveSourceKeys.has(layerSourceIdentityKey(layer))) {
          matched = false;
        }
        if (
          matched &&
          effectiveCharacterIds.size > 0 &&
          (layer.source.kind !== 'character' || !effectiveCharacterIds.has(layer.source.characterId))
        ) {
          matched = false;
        }
        if (
          matched &&
          effectiveSourceKinds.size > 0 &&
          !effectiveSourceKinds.has(layer.source.kind)
        ) {
          matched = false;
        }
        if (matched && sharedSceneId !== undefined) {
          if (shotWithLink.sharedSceneLink?.sharedSceneId !== sharedSceneId) {
            matched = false;
          } else if (sharedMemberId !== undefined) {
            if (shotWithLink.sharedSceneLink?.memberLayerIds?.[sharedMemberId] !== layer.id) {
              matched = false;
            }
          }
        } else if (matched && sharedMemberId !== undefined) {
          if (shotWithLink.sharedSceneLink?.memberLayerIds?.[sharedMemberId] !== layer.id) {
            matched = false;
          }
        }
        if (matched) pushTarget(shot.id, layer.id);
      }
      continue;
    }

    // Direct explicit target addresses within scope
    for (const addr of seedTargets) {
      if (addr.shotId !== shot.id) continue;
      if (shot.layers.some((layer) => layer.id === addr.layerId)) {
        pushTarget(shot.id, addr.layerId);
      }
    }
  }

  const eligibleTargets: ScopedLayerAddress[] = [];
  const skippedLocked: ScopedLayerAddress[] = [];
  const skippedBackground: ScopedLayerAddress[] = [];
  const skippedIncompatible: ScopedLayerSkippedReason[] = [];
  const touchedShotIds = new Set<string>();

  for (const addr of rawTargets) {
    const shot = project.shots.find((candidate) => candidate.id === addr.shotId);
    const layer = shot?.layers.find((candidate) => candidate.id === addr.layerId);
    if (!shot || !layer) continue;

    if (!includeBackground && shot.backgroundLayerId === layer.id) {
      skippedBackground.push(addr);
      continue;
    }
    if (!includeLocked && layer.locked) {
      skippedLocked.push(addr);
      continue;
    }
    if (checkCompatibility) {
      const reason = checkCompatibility(shot, layer);
      if (reason !== null) {
        skippedIncompatible.push({ ...addr, reason });
        continue;
      }
    }
    eligibleTargets.push(addr);
    touchedShotIds.add(shot.id);
  }

  return {
    scope,
    projectId: project.id,
    ...(options.projectInstanceId !== undefined
      ? { projectInstanceId: options.projectInstanceId }
      : {}),
    ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
    ...(options.commandKind !== undefined ? { commandKind: options.commandKind } : {}),
    targets: rawTargets,
    eligibleTargets,
    skippedLocked,
    skippedBackground,
    skippedIncompatible,
    shotCount: touchedShotIds.size,
  };
}

/**
 * Pure geometric intersection check for Canvas marquee (rubber-band) selection.
 * Selection eligibility is decoupled from layer locking (Q15): locked visible
 * non-background layers can be selected, and commands check edit eligibility.
 */
export function computeMarqueeIntersectingLayerIds(
  candidates: readonly MarqueeLayerBoundsCandidate[],
  rect: StageSelectionRect,
): string[] {
  const minX = Math.min(rect.x, rect.x + rect.width);
  const maxX = Math.max(rect.x, rect.x + rect.width);
  const minY = Math.min(rect.y, rect.y + rect.height);
  const maxY = Math.max(rect.y, rect.y + rect.height);

  if (maxX - minX <= 0 || maxY - minY <= 0) return [];

  const matched: string[] = [];
  for (const candidate of candidates) {
    if (candidate.isBackground || !candidate.visible) continue;
    const { x, y, width, height } = candidate.bounds;
    if (width <= 0 || height <= 0) continue;
    const intersects = x < maxX && x + width > minX && y < maxY && y + height > minY;
    if (intersects) matched.push(candidate.layerId);
  }
  return matched;
}
