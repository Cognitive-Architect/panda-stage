import {
  isFlaGraphicDefinition,
  type Asset,
  type Character,
  type Project,
  type ProjectAnimationDefinition,
} from '../models';
import { resolveBackgroundVisualDimensions } from '../selectors/canvasLayers';
import { resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';

export type SceneBackgroundRef =
  | { readonly kind: 'empty' }
  | { readonly kind: 'image'; readonly assetId: string }
  | { readonly kind: 'graphic'; readonly animationId: string };

export type ScenePropRef =
  | { readonly kind: 'image'; readonly assetId: string }
  | { readonly kind: 'animation'; readonly animationId: string };

export interface SceneCharacterRef {
  readonly characterId: string;
  readonly expressionId?: string;
  readonly mode: Character['mode'];
}

export interface SceneBackgroundCandidate {
  readonly ref: Exclude<SceneBackgroundRef, { readonly kind: 'empty' }>;
  readonly id: string;
  readonly name: string;
  readonly kind: 'image' | 'graphic';
  readonly usable: boolean;
  readonly reason?: string;
}

export interface SceneCharacterCandidate {
  readonly ref: SceneCharacterRef;
  readonly characterId: string;
  readonly name: string;
  readonly mode: Character['mode'];
  readonly expressionId?: string;
  readonly expressionName?: string;
  readonly expressionFallback?: string;
  readonly usable: boolean;
  readonly reason?: string;
}

export interface ScenePropCandidate {
  readonly ref: ScenePropRef;
  readonly id: string;
  readonly name: string;
  readonly kind: 'image' | 'animation';
  readonly usable: boolean;
  readonly reason?: string;
}

export type SceneMatchStatus =
  | 'empty'
  | 'matched'
  | 'ambiguous'
  | 'missing'
  | 'unusable'
  | 'skipped';

export function normalizeSceneResourceName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase();
}

function collectNonAdaptiveExpressionAssetIds(project: Project): Set<string> {
  return new Set(
    project.characters.flatMap((character) =>
      character.mode === 'adaptive-parts'
        ? []
        : character.expressions
            .map((expression) => expression.assetId)
            .filter((assetId): assetId is string => typeof assetId === 'string'),
    ),
  );
}

function isAnimationFramesValid(
  project: Project,
  animation: ProjectAnimationDefinition,
): { valid: boolean; reason?: string } {
  if (animation.frames.length === 0) {
    return { valid: false, reason: '动画缺少有效帧数据。' };
  }
  const nativeStructured =
    isFlaGraphicDefinition(animation) && animation.source.origin === 'native';
  if (nativeStructured) {
    // Native Definitions own editable structure instead of baked frame media.
    if (!animation.structure) {
      return { valid: false, reason: '原生元件缺少可编辑结构。' };
    }
    for (const frame of animation.frames) {
      if (!animation.structure.frames.some((candidate) => candidate.ordinal === frame.ordinal)) {
        return { valid: false, reason: '原生元件的帧缺少对应结构。' };
      }
    }
    return { valid: true };
  }
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
  for (const frame of animation.frames) {
    const frameAsset = frame.assetId ? assetsById.get(frame.assetId) : undefined;
    if (
      !frameAsset ||
      frameAsset.kind !== 'image' ||
      frameAsset.sha256 !== frame.sha256
    ) {
      return { valid: false, reason: '动画引用的帧图片缺失或哈希不一致。' };
    }
  }
  return { valid: true };
}

/**
 * List all usable background candidates in the project (image assets + FLA Graphic
 * definitions that pass `resolveBackgroundVisualDimensions`).
 */
export function listUsableBackgroundCandidates(
  project: Project,
): readonly SceneBackgroundCandidate[] {
  const expressionAssetIds = collectNonAdaptiveExpressionAssetIds(project);
  const candidates: SceneBackgroundCandidate[] = [];

  for (const asset of project.assets) {
    if (asset.kind !== 'image') continue;
    if (expressionAssetIds.has(asset.id)) continue;
    const dimensions = resolveBackgroundVisualDimensions(project, {
      source: { kind: 'asset', assetId: asset.id },
    });
    candidates.push({
      ref: { kind: 'image', assetId: asset.id },
      id: asset.id,
      name: asset.name,
      kind: 'image',
      usable: dimensions !== null,
      ...(dimensions === null ? { reason: '图片尺寸无效，无法作为背景。' } : {}),
    });
  }

  for (const animation of project.animations) {
    if (!isFlaGraphicDefinition(animation)) continue;
    const framesCheck = isAnimationFramesValid(project, animation);
    const dimensions = framesCheck.valid
      ? resolveBackgroundVisualDimensions(project, {
          source: { kind: 'animation', animationId: animation.id },
          animationFirstFrame: 0,
        })
      : null;
    const usable = framesCheck.valid && dimensions !== null;
    candidates.push({
      ref: { kind: 'graphic', animationId: animation.id },
      id: animation.id,
      name: animation.name,
      kind: 'graphic',
      usable,
      ...(!usable
        ? { reason: framesCheck.reason ?? '元件无法渲染为镜头背景。' }
        : {}),
    });
  }

  return candidates;
}

/**
 * List all characters in the project with usability checks covering
 * `single-image`, `composite`, and `adaptive-parts`.
 */
export function listUsableCharacterCandidates(
  project: Project,
  requestedExpressionName?: string,
  explicitExpressionId?: string,
): readonly SceneCharacterCandidate[] {
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
  const normalizedExpr = requestedExpressionName
    ? normalizeSceneResourceName(requestedExpressionName)
    : null;

  return project.characters.map((character): SceneCharacterCandidate => {
    const expressions = character.expressions ?? [];
    const usableExpression = (entry: (typeof expressions)[number]) =>
      entry.visualSource
        ? Boolean(resolveCharacterFaceSourceOrNull(project, entry.visualSource))
        : Boolean(entry.assetId && assetsById.get(entry.assetId)?.kind === 'image');
    const facesEnabled = character.mode !== 'adaptive-parts' || Boolean(character.faceBinding);
    const requested = facesEnabled && (explicitExpressionId || normalizedExpr)
      ? expressions.find(entry => (explicitExpressionId ? entry.id === explicitExpressionId :
          normalizeSceneResourceName(entry.name) === normalizedExpr) && usableExpression(entry))
      : undefined;
    const defaultExpression = facesEnabled
      ? expressions.find(entry => entry.id === character.defaultExpressionId && usableExpression(entry)) ??
        expressions.find(usableExpression)
      : undefined;
    // Adaptive layers with no explicit resolved face inherit the current
    // Character default rather than freezing its Expression ID at staging.
    const picked = explicitExpressionId || character.mode === 'adaptive-parts'
      ? requested : requested ?? defaultExpression;
    const usable = explicitExpressionId ? Boolean(requested)
      : character.mode === 'adaptive-parts' || Boolean(picked);
    const expressionFallback = usable && normalizedExpr && !requested && !explicitExpressionId
      ? `角色「${character.name}」没有可用的「${requestedExpressionName}」表情，先使用默认外观。`
      : undefined;
    return {
      ref: { characterId: character.id, ...(picked ? { expressionId: picked.id } : {}), mode: character.mode },
      characterId: character.id,
      name: character.name,
      mode: character.mode,
      ...(picked ? { expressionId: picked.id, expressionName: picked.name } : {}),
      ...(expressionFallback ? { expressionFallback } : {}),
      usable,
      ...(!usable ? { reason: explicitExpressionId
        ? `角色「${character.name}」无法使用所选表情。`
        : `角色「${character.name}」缺少可用的默认外观。` } : {}),
    };
  });
}

/**
 * List all usable prop candidates (standalone image assets + valid animation/Graphic
 * definitions).
 */
export function listUsablePropCandidates(
  project: Project,
): readonly ScenePropCandidate[] {
  const expressionAssetIds = collectNonAdaptiveExpressionAssetIds(project);
  const candidates: ScenePropCandidate[] = [];

  for (const asset of project.assets) {
    if (asset.kind !== 'image') continue;
    if (expressionAssetIds.has(asset.id)) continue;
    candidates.push({
      ref: { kind: 'image', assetId: asset.id },
      id: asset.id,
      name: asset.name,
      kind: 'image',
      usable: true,
    });
  }

  for (const animation of project.animations) {
    const framesCheck = isAnimationFramesValid(project, animation);
    candidates.push({
      ref: { kind: 'animation', animationId: animation.id },
      id: animation.id,
      name: animation.name,
      kind: 'animation',
      usable: framesCheck.valid,
      ...(!framesCheck.valid ? { reason: framesCheck.reason } : {}),
    });
  }

  return candidates;
}

export interface ResolvedBackgroundMatch {
  readonly queryName: string | null;
  readonly status: SceneMatchStatus;
  readonly selectedRef: SceneBackgroundRef;
  readonly selectedName: string | null;
  readonly candidates: readonly SceneBackgroundCandidate[];
  readonly manualOverride: boolean;
  readonly message?: string;
}

export function resolveBackgroundMatch(
  project: Project,
  queryName: string | null,
  override?: SceneBackgroundRef | 'skip',
): ResolvedBackgroundMatch {
  const allCandidates = listUsableBackgroundCandidates(project);
  const usableCandidates = allCandidates.filter((c) => c.usable);

  if (override === 'skip' || override?.kind === 'empty') {
    return {
      queryName,
      status: 'empty',
      selectedRef: { kind: 'empty' },
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: true,
      message: '已选择使用空背景。',
    };
  }

  if (override) {
    const found = allCandidates.find((candidate) =>
      override.kind === 'image'
        ? candidate.ref.kind === 'image' && candidate.ref.assetId === override.assetId
        : candidate.ref.kind === 'graphic' && candidate.ref.animationId === override.animationId,
    );
    if (!found) {
      return {
        queryName,
        status: 'missing',
        selectedRef: { kind: 'empty' },
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: true,
        message: '手动选择的背景素材已不存在，将回退为空背景。',
      };
    }
    if (!found.usable) {
      return {
        queryName,
        status: 'unusable',
        selectedRef: { kind: 'empty' },
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: true,
        message: found.reason ?? `背景「${found.name}」不可用，将回退为空背景。`,
      };
    }
    return {
      queryName,
      status: 'matched',
      selectedRef: found.ref,
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: true,
    };
  }

  if (!queryName) {
    return {
      queryName: null,
      status: 'empty',
      selectedRef: { kind: 'empty' },
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: false,
    };
  }

  const key = normalizeSceneResourceName(queryName);
  // Q29 / R002: Explicit project-level background alias rules take precedence over name lookup.
  const matchingRule = (project.projectRules ?? []).find(
    (rule) =>
      rule.kind === 'background-alias' &&
      normalizeSceneResourceName(rule.matchText) === key,
  );
  if (matchingRule) {
    const found = allCandidates.find((candidate) =>
      matchingRule.targetKind === 'asset'
        ? candidate.ref.kind === 'image' && candidate.ref.assetId === matchingRule.targetId
        : matchingRule.targetKind === 'animation'
          ? candidate.ref.kind === 'graphic' && candidate.ref.animationId === matchingRule.targetId
          : false,
    );
    if (!found) {
      return {
        queryName,
        status: 'missing',
        selectedRef: { kind: 'empty' },
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: false,
        message: `工程规则「${matchingRule.matchText}」指向的背景目标已不存在，请更新规则或手动选择。`,
      };
    }
    if (!found.usable) {
      return {
        queryName,
        status: 'unusable',
        selectedRef: { kind: 'empty' },
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: false,
        message: found.reason ?? `工程规则「${matchingRule.matchText}」指向的背景「${found.name}」不可用。`,
      };
    }
    return {
      queryName,
      status: 'matched',
      selectedRef: found.ref,
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: false,
      message: `已命中工程规则「${matchingRule.matchText}」`,
    };
  }

  const exact = allCandidates.filter(
    (candidate) => normalizeSceneResourceName(candidate.name) === key,
  );
  const exactUsable = exact.filter((candidate) => candidate.usable);

  if (exactUsable.length === 1) {
    const chosen = exactUsable[0]!;
    return {
      queryName,
      status: 'matched',
      selectedRef: chosen.ref,
      selectedName: chosen.name,
      candidates: usableCandidates,
      manualOverride: false,
    };
  }

  if (exactUsable.length > 1) {
    return {
      queryName,
      status: 'ambiguous',
      selectedRef: { kind: 'empty' },
      selectedName: null,
      candidates: exactUsable,
      manualOverride: false,
      message: `背景「${queryName}」匹配到 ${exactUsable.length} 个同名素材，请手动指定（或使用空背景）。`,
    };
  }

  if (exact.length > 0) {
    return {
      queryName,
      status: 'unusable',
      selectedRef: { kind: 'empty' },
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: false,
      message: exact[0]!.reason ?? `背景「${queryName}」不可用作镜头背景，已回退为空背景。`,
    };
  }

  // Check whether a non-image asset (e.g. audio/video) shares this name to give a clearer hint.
  const unsupportedAsset: Asset | undefined = project.assets.find(
    (asset) => normalizeSceneResourceName(asset.name) === key && asset.kind !== 'image',
  );
  if (unsupportedAsset) {
    return {
      queryName,
      status: 'unusable',
      selectedRef: { kind: 'empty' },
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: false,
      message: `「${queryName}」不是可用的图片或元件背景，已回退为空背景。`,
    };
  }

  return {
    queryName,
    status: 'missing',
    selectedRef: { kind: 'empty' },
    selectedName: null,
    candidates: usableCandidates,
    manualOverride: false,
    message: `未找到背景「${queryName}」，可手动选择或使用空背景。`,
  };
}

export interface ResolvedCharacterMatch {
  readonly index: number;
  readonly queryName: string;
  readonly expressionName?: string;
  readonly status: SceneMatchStatus;
  readonly selectedRef: SceneCharacterRef | null;
  readonly selectedName: string | null;
  readonly candidates: readonly SceneCharacterCandidate[];
  readonly manualOverride: boolean;
  readonly message?: string;
}

export function resolveCharacterMatch(
  project: Project,
  index: number,
  queryName: string,
  expressionName?: string,
  override?: { readonly characterId: string; readonly expressionId?: string } | 'skip',
): ResolvedCharacterMatch {
  const allCandidates = listUsableCharacterCandidates(project, expressionName);
  const usableCandidates = allCandidates.filter((c) => c.usable);

  if (override === 'skip') {
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'skipped',
      selectedRef: null,
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: true,
      message: `已跳过角色「${queryName}」。`,
    };
  }

  if (override) {
    const found = (override.expressionId
      ? listUsableCharacterCandidates(project, undefined, override.expressionId) : allCandidates)
      .find(candidate => candidate.characterId === override.characterId);
    if (!found) {
      return {
        index,
        queryName,
        ...(expressionName ? { expressionName } : {}),
        status: 'missing',
        selectedRef: null,
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: true,
        message: '手动选择的角色已不存在。',
      };
    }
    if (!found.usable) {
      return {
        index,
        queryName,
        ...(expressionName ? { expressionName } : {}),
        status: 'unusable',
        selectedRef: null,
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: true,
        message: found.reason ?? `角色「${found.name}」无法使用所选表情。`,
      };
    }
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'matched',
      selectedRef: found.ref,
      ...(found.expressionFallback ? { message: found.expressionFallback } : {}),
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: true,
    };
  }

  const key = normalizeSceneResourceName(queryName);
  // Q29 / R002: Explicit project-level character alias rules take precedence over name lookup.
  const matchingCharRule = (project.projectRules ?? []).find(
    (rule) =>
      rule.kind === 'character-alias' &&
      rule.targetKind === 'character' &&
      normalizeSceneResourceName(rule.matchText) === key,
  );
  if (matchingCharRule) {
    const found = allCandidates.find(
      (candidate) => candidate.characterId === matchingCharRule.targetId,
    );
    if (!found) {
      return {
        index,
        queryName,
        ...(expressionName ? { expressionName } : {}),
        status: 'missing',
        selectedRef: null,
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: false,
        message: `工程规则「${matchingCharRule.matchText}」指向的角色已不存在，请更新规则或手动选择。`,
      };
    }
    if (!found.usable) {
      return {
        index,
        queryName,
        ...(expressionName ? { expressionName } : {}),
        status: 'unusable',
        selectedRef: null,
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: false,
        message: found.reason ?? `工程规则「${matchingCharRule.matchText}」指向的角色「${found.name}」不可用。`,
      };
    }
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'matched',
      selectedRef: found.ref,
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: false,
      message: found.expressionFallback
        ? `已命中工程规则「${matchingCharRule.matchText}」；${found.expressionFallback}`
        : `已命中工程规则「${matchingCharRule.matchText}」`,
    };
  }

  const exact = allCandidates.filter(
    (candidate) => normalizeSceneResourceName(candidate.name) === key,
  );
  const allExactUsable = exact.filter((candidate) => candidate.usable);
  const realIds = new Set(project.characters.filter(character =>
    character.appearanceStatus !== 'placeholder').map(character => character.id));
  const realMatches = allExactUsable.filter(candidate => realIds.has(candidate.characterId));
  const exactUsable = realMatches.length ? realMatches : allExactUsable;

  if (exactUsable.length === 1) {
    const chosen = exactUsable[0]!;
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'matched',
      selectedRef: chosen.ref,
      selectedName: chosen.name,
      candidates: usableCandidates,
      manualOverride: false,
      ...(chosen.expressionFallback ? { message: chosen.expressionFallback } : {}),
    };
  }

  if (exactUsable.length > 1) {
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'ambiguous',
      selectedRef: null,
      selectedName: null,
      candidates: exactUsable,
      manualOverride: false,
      message: `角色「${queryName}」匹配到 ${exactUsable.length} 个同名角色，请手动指定或跳过。`,
    };
  }

  if (exact.length > 0) {
    return {
      index,
      queryName,
      ...(expressionName ? { expressionName } : {}),
      status: 'unusable',
      selectedRef: null,
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: false,
      message: exact[0]!.reason ?? `角色「${queryName}」当前不可用。`,
    };
  }

  return {
    index,
    queryName,
    ...(expressionName ? { expressionName } : {}),
    status: 'missing',
    selectedRef: null,
    selectedName: null,
    candidates: usableCandidates,
    manualOverride: false,
    message: `未找到角色「${queryName}」，可手动选择或跳过。`,
  };
}

export interface ResolvedPropMatch {
  readonly index: number;
  readonly queryName: string;
  readonly status: SceneMatchStatus;
  readonly selectedRef: ScenePropRef | null;
  readonly selectedName: string | null;
  readonly candidates: readonly ScenePropCandidate[];
  readonly manualOverride: boolean;
  readonly message?: string;
}

export function resolvePropMatch(
  project: Project,
  index: number,
  queryName: string,
  override?: ScenePropRef | 'skip',
): ResolvedPropMatch {
  const allCandidates = listUsablePropCandidates(project);
  const usableCandidates = allCandidates.filter((c) => c.usable);

  if (override === 'skip') {
    return {
      index,
      queryName,
      status: 'skipped',
      selectedRef: null,
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: true,
      message: `已跳过道具「${queryName}」。`,
    };
  }

  if (override) {
    const found = allCandidates.find((candidate) =>
      override.kind === 'image'
        ? candidate.ref.kind === 'image' && candidate.ref.assetId === override.assetId
        : candidate.ref.kind === 'animation' && candidate.ref.animationId === override.animationId,
    );
    if (!found) {
      return {
        index,
        queryName,
        status: 'missing',
        selectedRef: null,
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: true,
        message: '手动选择的道具素材已不存在。',
      };
    }
    if (!found.usable) {
      return {
        index,
        queryName,
        status: 'unusable',
        selectedRef: null,
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: true,
        message: found.reason ?? `道具「${found.name}」不可用。`,
      };
    }
    return {
      index,
      queryName,
      status: 'matched',
      selectedRef: found.ref,
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: true,
    };
  }

  const key = normalizeSceneResourceName(queryName);
  // Q29 / R002: Explicit project-level prop alias rules take precedence over name lookup.
  const matchingPropRule = (project.projectRules ?? []).find(
    (rule) =>
      rule.kind === 'prop-alias' &&
      normalizeSceneResourceName(rule.matchText) === key,
  );
  if (matchingPropRule) {
    const found = allCandidates.find((candidate) =>
      matchingPropRule.targetKind === 'asset'
        ? candidate.ref.kind === 'image' && candidate.ref.assetId === matchingPropRule.targetId
        : matchingPropRule.targetKind === 'animation'
          ? candidate.ref.kind === 'animation' && candidate.ref.animationId === matchingPropRule.targetId
          : false,
    );
    if (!found) {
      return {
        index,
        queryName,
        status: 'missing',
        selectedRef: null,
        selectedName: null,
        candidates: usableCandidates,
        manualOverride: false,
        message: `工程规则「${matchingPropRule.matchText}」指向的道具已不存在，请更新规则或手动选择。`,
      };
    }
    if (!found.usable) {
      return {
        index,
        queryName,
        status: 'unusable',
        selectedRef: null,
        selectedName: found.name,
        candidates: usableCandidates,
        manualOverride: false,
        message: found.reason ?? `工程规则「${matchingPropRule.matchText}」指向的道具「${found.name}」不可用。`,
      };
    }
    return {
      index,
      queryName,
      status: 'matched',
      selectedRef: found.ref,
      selectedName: found.name,
      candidates: usableCandidates,
      manualOverride: false,
      message: `已命中工程规则「${matchingPropRule.matchText}」`,
    };
  }

  const exact = allCandidates.filter(
    (candidate) => normalizeSceneResourceName(candidate.name) === key,
  );
  const exactUsable = exact.filter((candidate) => candidate.usable);

  if (exactUsable.length === 1) {
    const chosen = exactUsable[0]!;
    return {
      index,
      queryName,
      status: 'matched',
      selectedRef: chosen.ref,
      selectedName: chosen.name,
      candidates: usableCandidates,
      manualOverride: false,
    };
  }

  if (exactUsable.length > 1) {
    return {
      index,
      queryName,
      status: 'ambiguous',
      selectedRef: null,
      selectedName: null,
      candidates: exactUsable,
      manualOverride: false,
      message: `道具「${queryName}」匹配到 ${exactUsable.length} 个同名素材，请手动指定或跳过。`,
    };
  }

  if (exact.length > 0) {
    return {
      index,
      queryName,
      status: 'unusable',
      selectedRef: null,
      selectedName: null,
      candidates: usableCandidates,
      manualOverride: false,
      message: exact[0]!.reason ?? `道具「${queryName}」不可用。`,
    };
  }

  return {
    index,
    queryName,
    status: 'missing',
    selectedRef: null,
    selectedName: null,
    candidates: usableCandidates,
    manualOverride: false,
    message: `未找到道具「${queryName}」，可手动选择或跳过。`,
  };
}
