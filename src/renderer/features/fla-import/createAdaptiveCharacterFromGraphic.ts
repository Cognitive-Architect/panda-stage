import {
  buildAdaptivePartsFromFlaGraphicSubtrees,
  collectFlaGraphicSubtreeSelections,
  isFlaGraphicDefinition,
  type FlaGraphicAuthorPoseReference,
  type FlaGraphicAuthorPoseResolution,
  type FlaGraphicDefinition,
  type FlaGraphicSavedLayoutResolution,
  type FlaGraphicSubtreeCollectionResult,
  type FlaGraphicSubtreeCollectionSkippedItem,
} from '../../../domain';
import type {
  FlaGraphicInstanceCommitErrorCode,
  FlaGraphicInstanceCommitRequest,
  FlaGraphicInstanceCommitResponse,
} from '../../../shared/fla-graphic-instance-api';
import type { CharacterStore } from '../../stores/characterStore';
import {
  EditorProjectStore,
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import {
  commitFlaGraphicInstanceWithLease,
  FlaGraphicImportError,
  type EditableFlaGraphicInstancePreview,
} from './fla-graphic-instance-import';

interface GraphicActionUnit {
  readonly unitId: string;
  readonly name: string;
  readonly reusedAnimationId?: string;
}

export interface CreateAdaptiveCharacterFromGraphicInput {
  readonly actionUnits?: readonly GraphicActionUnit[];
  readonly onActionCommitted?: (unitId: string, animationId: string) => void;
  readonly preview: EditableFlaGraphicInstancePreview;
  readonly unitId: string;
  readonly characterName?: string;
  readonly poseFrameOrdinal?: number;
  readonly reusedAnimationId?: string;
}

export type FlaGraphicAutoPlacedOrigin =
  | 'author-pose'
  | 'saved-layout'
  | 'author-pose-and-layout';

export type CreateAdaptiveCharacterFromGraphicResult =
  | {
      readonly ok: true;
      readonly animationId: string;
      readonly characterId: string;
      readonly characterName: string;
      readonly partCount: number;
      readonly autoPlacedCount: number;
      readonly authorPosePlacedCount?: number;
      readonly savedLayoutPlacedCount?: number;
      readonly availableSavedLayoutCount?: number;
      readonly autoPlacedOrigin?: FlaGraphicAutoPlacedOrigin | null;
      readonly autoPlacedReferenceLabel?: string | null;
      readonly skipped: readonly FlaGraphicSubtreeCollectionSkippedItem[];
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly kind:
        | 'definition-commit-failed'
        | 'no-multipart-candidates'
        | 'character-create-failed';
      readonly code?: FlaGraphicInstanceCommitErrorCode | string;
      readonly animationId?: string;
      readonly definitionName?: string;
      readonly collection?: FlaGraphicSubtreeCollectionResult;
      readonly message: string;
    };

export type CreateAdaptiveCharacterFromGraphic = (
  input: CreateAdaptiveCharacterFromGraphicInput,
) => Promise<CreateAdaptiveCharacterFromGraphicResult>;

export interface CreateAdaptiveCharacterFromGraphicDependencies
  extends CreateAdaptiveCharacterFromGraphicInput {
  readonly api: {
    commitGraphicInstance(
      request: FlaGraphicInstanceCommitRequest,
    ): Promise<FlaGraphicInstanceCommitResponse>;
  };
  readonly store?: EditorProjectStore;
  readonly characters: Pick<CharacterStore, 'createAdaptiveParts'>;
  readonly ensureMainSnapshot?: (snapshot: EditorProjectSnapshot) => Promise<void>;
}

export interface FlaGraphicPlacementNoticeMeta {
  readonly autoPlacedCount?: number;
  readonly authorPosePlacedCount?: number;
  readonly savedLayoutPlacedCount?: number;
  readonly availableSavedLayoutCount?: number;
  readonly autoPlacedOrigin?: FlaGraphicAutoPlacedOrigin | null;
}

const MAX_CACHED_AUTHOR_POSE_REFERENCES = 32;

interface CachedAuthorPoseReferenceEntry {
  readonly openInstanceId: number;
  readonly sourceSha256: string;
  readonly sessionId: string;
  readonly poseIdentity: string;
  readonly unitId: string;
  readonly references: readonly FlaGraphicAuthorPoseReference[];
}

const authorPoseReferenceCacheByStore = new WeakMap<
  EditorProjectStore,
  Map<string, CachedAuthorPoseReferenceEntry>
>();

function getStoreAuthorPoseCache(
  store: EditorProjectStore,
): Map<string, CachedAuthorPoseReferenceEntry> {
  let cache = authorPoseReferenceCacheByStore.get(store);
  if (!cache) {
    cache = new Map();
    authorPoseReferenceCacheByStore.set(store, cache);
  }
  return cache;
}

function makeAuthorPoseCacheKey(
  projectRoot: string,
  projectId: string,
  openInstanceId: number,
  animationId: string,
): string {
  return `${projectRoot}\0${projectId}\0${openInstanceId}\0${animationId}`;
}

function pruneStaleAuthorPoseCache(
  cache: Map<string, CachedAuthorPoseReferenceEntry>,
  projectRoot: string,
  projectId: string,
  openInstanceId: number,
): void {
  const activePrefix = `${projectRoot}\0${projectId}\0${openInstanceId}\0`;
  for (const [key, entry] of cache.entries()) {
    if (entry.openInstanceId !== openInstanceId || !key.startsWith(activePrefix)) {
      cache.delete(key);
    }
  }
}

export function formatFlaGraphicSkippedSummary(
  partCount: number,
  skipped: readonly FlaGraphicSubtreeCollectionSkippedItem[],
  warnings: readonly string[] = [],
  placement?: FlaGraphicPlacementNoticeMeta,
): string | undefined {
  const uniqueWarnings = Array.from(
    new Set(warnings.map((warning) => warning.trim()).filter(Boolean)),
  );
  const autoPlacedCount = placement?.autoPlacedCount ?? 0;
  const authorCount = placement?.authorPosePlacedCount ?? 0;
  const layoutCount = placement?.savedLayoutPlacedCount ?? 0;
  const availableLayoutCount = placement?.availableSavedLayoutCount ?? 0;
  const placementLead =
    autoPlacedCount > 0
      ? placement?.autoPlacedOrigin === 'author-pose-and-layout' && authorCount > 0 && layoutCount > 0
        ? `已按参考姿势还原 ${authorCount}/${partCount} 个零件，并按已保存布局补充摆放 ${layoutCount} 个零件`
        : placement?.autoPlacedOrigin === 'saved-layout'
          ? `已按已保存布局自动摆放 ${autoPlacedCount}/${partCount} 个零件`
          : `已按参考姿势自动还原 ${autoPlacedCount}/${partCount} 个零件`
      : null;
  const ambiguousLayoutNote =
    layoutCount === 0 && availableLayoutCount > 1
      ? `检测到 ${availableLayoutCount} 个可用已保存布局，未自动选择；可在工作区中选择套用`
      : null;
  const combinedPlacementLead =
    placementLead && ambiguousLayoutNote
      ? `${placementLead}（${ambiguousLayoutNote}）`
      : placementLead ?? ambiguousLayoutNote;

  if (skipped.length === 0 && uniqueWarnings.length === 0) {
    return combinedPlacementLead ?? undefined;
  }
  if (skipped.length > 0 && uniqueWarnings.length === 0) {
    const firstReason = skipped[0]?.reason?.trim();
    const detail = firstReason ? `（${firstReason}）` : '';
    if (combinedPlacementLead) {
      return `${combinedPlacementLead}，已跳过 ${skipped.length} 个不支持独立提取的节点${detail}`;
    }
    return `已创建 ${partCount} 个可编辑零件，已跳过 ${skipped.length} 个不支持独立提取的节点${detail}`;
  }
  if (skipped.length === 0) {
    if (combinedPlacementLead) {
      return `${combinedPlacementLead}，部分内容存在限制或已跳过：${uniqueWarnings.join('；')}`;
    }
    return `角色已创建（${partCount} 个可编辑零件），部分内容存在限制或已跳过：${uniqueWarnings.join('；')}`;
  }
  const firstReason = skipped[0]?.reason?.trim();
  const extraWarnings = uniqueWarnings.filter((warning) => warning !== firstReason);
  const details = Array.from(
    new Set([...(firstReason ? [firstReason] : []), ...extraWarnings]),
  );
  const suffix = details.length > 0 ? `（${details.join('；')}）` : '';
  if (combinedPlacementLead) {
    return `${combinedPlacementLead}，已跳过 ${skipped.length} 个不支持独立提取的节点${suffix}`;
  }
  return `角色已创建（${partCount} 个可编辑零件），已跳过 ${skipped.length} 个不支持独立提取的节点${suffix}`;
}

async function prepareGraphicDefinition(
  options: CreateAdaptiveCharacterFromGraphicDependencies,
): Promise<
  | { ok: true; definition: FlaGraphicDefinition; authorPoseReferences?: readonly FlaGraphicAuthorPoseReference[] }
  | Extract<CreateAdaptiveCharacterFromGraphicResult, { ok: false }>
> {
  const store = options.store ?? editorProjectStore;
  const snapshot = store.getSnapshot();
  const openInstanceId = store.getProjectInstanceId();
  if (!snapshot || openInstanceId === null) {
    return {
      ok: false,
      kind: 'definition-commit-failed',
      code: 'PROJECT_NOT_TRACKED',
      message: '请先打开项目。',
    };
  }

  const storeAuthorPoseCache = getStoreAuthorPoseCache(store);
  pruneStaleAuthorPoseCache(
    storeAuthorPoseCache,
    snapshot.projectRoot,
    snapshot.project.id,
    openInstanceId,
  );

  const reusedDefinition = options.reusedAnimationId
    ? snapshot.project.animations.find(
        (candidate): candidate is FlaGraphicDefinition =>
          candidate.id === options.reusedAnimationId && isFlaGraphicDefinition(candidate),
      )
    : undefined;

  let animationId: string | undefined = reusedDefinition?.id;
  let authorPoseReferences: readonly FlaGraphicAuthorPoseReference[] | undefined;

  if (reusedDefinition && animationId) {
    const cacheKey = makeAuthorPoseCacheKey(
      snapshot.projectRoot,
      snapshot.project.id,
      openInstanceId,
      animationId,
    );
    const cached = storeAuthorPoseCache.get(cacheKey);
    if (
      cached &&
      cached.openInstanceId === openInstanceId &&
      cached.sourceSha256 === reusedDefinition.source.sha256 &&
      cached.sessionId === options.preview.sessionId &&
      cached.poseIdentity === options.preview.poseIdentity &&
      cached.unitId === options.unitId
    ) {
      authorPoseReferences = cached.references;
    }
  }

  if (!animationId) {
    const { preview, unitId } = options;
    try {
      const response = await commitFlaGraphicInstanceWithLease({
        store,
        snapshot,
        openInstanceId,
        preview,
        unitId,
        startTimeMs: 0,
        commandLabel: '导入 FLA 元件',
        staleSnapshotMessage: '项目状态已更新，请重试。',
        mismatchedSessionMessage: 'Main Process 返回的元件结果与当前打开的项目不一致。',
        beforeCommit: options.ensureMainSnapshot,
        commitGraphicInstance: (request) => options.api.commitGraphicInstance(request),
      });
      animationId = response.animationId;
      authorPoseReferences = response.authorPoseReferences;
      if (authorPoseReferences?.length) {
        const committedDefinition = response.project.animations.find(
          (candidate): candidate is FlaGraphicDefinition =>
            candidate.id === response.animationId && isFlaGraphicDefinition(candidate),
        );
        const cacheKey = makeAuthorPoseCacheKey(
          response.projectRoot,
          response.projectId,
          response.openInstanceId,
          response.animationId,
        );
        if (storeAuthorPoseCache.size >= MAX_CACHED_AUTHOR_POSE_REFERENCES) {
          const oldestKey = storeAuthorPoseCache.keys().next().value;
          if (oldestKey !== undefined) {
            storeAuthorPoseCache.delete(oldestKey);
          }
        }
        storeAuthorPoseCache.set(cacheKey, {
          openInstanceId: response.openInstanceId,
          sourceSha256: committedDefinition?.source.sha256 ?? options.preview.poseIdentity,
          sessionId: options.preview.sessionId,
          poseIdentity: options.preview.poseIdentity,
          unitId: options.unitId,
          references: authorPoseReferences,
        });
      }
    } catch (error) {
      if (error instanceof FlaGraphicImportError) {
        return {
          ok: false,
          kind: 'definition-commit-failed',
          code: error.code,
          message: error.message,
        };
      }
      return {
        ok: false,
        kind: 'definition-commit-failed',
        message: error instanceof Error ? error.message : '无法保存 FLA 元件，请重试。',
      };
    }
  }

  const liveSnapshot = store.getSnapshot();
  if (!liveSnapshot) {
    return {
      ok: false,
      kind: 'character-create-failed',
      animationId,
      message: '项目已关闭，无法创建角色。',
    };
  }
  const definition = liveSnapshot.project.animations.find(
    (candidate): candidate is FlaGraphicDefinition =>
      candidate.id === animationId && isFlaGraphicDefinition(candidate),
  );
  if (!definition) {
    return {
      ok: false,
      kind: 'definition-commit-failed',
      animationId,
      message: '找不到已保存的原元件，请重试。',
    };
  }

  return { ok: true, definition, authorPoseReferences };
}

export async function createAdaptiveCharacterFromFlaGraphic(
  options: CreateAdaptiveCharacterFromGraphicDependencies,
): Promise<CreateAdaptiveCharacterFromGraphicResult> {
  const store = options.store ?? editorProjectStore;
  const openInstanceId = store.getProjectInstanceId();
  const units = options.actionUnits?.length ? options.actionUnits : [{
    unitId: options.unitId, name: '', reusedAnimationId: options.reusedAnimationId,
  }];
  if (units.length > 64) {
    return { ok: false, kind: 'character-create-failed', message: '一个角色最多可以保存 64 个动作。' };
  }
  const graphicActions: { animationId: string; name: string }[] = [];
  const actionWarnings: string[] = [];
  const names = new Set<string>();
  let base: {
    definition: FlaGraphicDefinition;
    authorPoseReferences?: readonly FlaGraphicAuthorPoseReference[];
    frameOrdinal: number;
    collection: FlaGraphicSubtreeCollectionResult;
  } | undefined;
  for (const unit of units) {
    // Each definition advances the project revision. Take a fresh lease for the
    // next occurrence, but never carry a batch across project reopens.
    const prepared = await prepareGraphicDefinition({
      ...options, unitId: unit.unitId, reusedAnimationId: unit.reusedAnimationId,
    });
    if (!prepared.ok) return prepared;
    const current = store.getSnapshot();
    if (!current || store.getProjectInstanceId() !== openInstanceId) {
      return { ok: false, kind: 'character-create-failed', code: 'PROJECT_NOT_TRACKED', message: '目标工程已变化。' };
    }
    const { definition } = prepared;
    if (options.actionUnits?.length) {
      options.onActionCommitted?.(unit.unitId, definition.id);
      const stem = (unit.name.trim() || definition.name).slice(0, 200);
      let name = stem;
      for (let n = 2; names.has(name.toLocaleLowerCase()); n++) {
        name = `${stem.slice(0, 190)} (${n})`;
      }
      names.add(name.toLocaleLowerCase());
      graphicActions.push({ animationId: definition.id, name });
      if (!definition.structure) actionWarnings.push(`「${name}」可播放，不能拆件编辑`);
    }
    // A single-piece pose can still play as an action. Use the first pose with
    // editable siblings for the assembly without flattening any of the actions.
    if (!base || base.collection.selections.length < 2) {
      const frameOrdinal = options.poseFrameOrdinal ?? definition.structure?.frames[0]?.ordinal ?? 0;
      base = {
        definition, frameOrdinal, authorPoseReferences: prepared.authorPoseReferences,
        collection: collectFlaGraphicSubtreeSelections({ definition, frameOrdinal, assets: current.project.assets }),
      };
    }
  }
  const liveSnapshot = store.getSnapshot();
  if (!base || !liveSnapshot) {
    return { ok: false, kind: 'character-create-failed', code: 'PROJECT_NOT_TRACKED', message: '请先打开项目。' };
  }
  const { definition, frameOrdinal, collection, authorPoseReferences } = base;
  if (!definition.structure) {
    return {
      ok: false,
      kind: 'no-multipart-candidates',
      animationId: definition.id,
      definitionName: definition.name,
      message: '已保存原元件，但该元件缺少可用于自动拆件的结构信息，可在结构树中继续查看。',
    };
  }
  if (collection.selections.length < 2) {
    const reason = collection.skipped[0]?.reason ?? collection.warnings[0];
    const detail = reason ? `（${reason}）` : '';
    return {
      ok: false,
      kind: 'no-multipart-candidates',
      animationId: definition.id,
      definitionName: definition.name,
      collection,
      message: `该元件当前没有可拆分的多个独立零件${detail}，已保留原元件，可在素材库「导入元件」或结构树中继续使用。`,
    };
  }

  try {
    const authorPoseRef: { current: FlaGraphicAuthorPoseResolution | null } = { current: null };
    const savedLayoutRef: { current: FlaGraphicSavedLayoutResolution | null } = { current: null };
    const createInput = buildAdaptivePartsFromFlaGraphicSubtrees({
      project: liveSnapshot.project,
      definition,
      frameOrdinal,
      selections: collection.selections,
      ...(options.characterName?.trim()
        ? { characterName: options.characterName.trim() }
        : {}),
      applyAuthorPose: true,
      ...(authorPoseReferences?.length ? { authorPoseReferences } : {}),
      onAuthorPoseResolved: (resolution) => {
        authorPoseRef.current = resolution;
      },
      applySavedLayoutReuse: true,
      onSavedLayoutResolved: (resolution) => {
        savedLayoutRef.current = resolution;
      },
    });
    const authorPoseCount = authorPoseRef.current?.matchedCount ?? 0;
    const savedLayoutCount = savedLayoutRef.current?.matchedCount ?? 0;
    const availableSavedLayoutCount = savedLayoutRef.current?.availableTemplates.length ?? 0;
    const autoPlacedCount = authorPoseCount + savedLayoutCount;
    const autoPlacedOrigin: FlaGraphicAutoPlacedOrigin | null =
      authorPoseCount > 0 && savedLayoutCount > 0
        ? 'author-pose-and-layout'
        : authorPoseCount > 0
          ? 'author-pose'
          : savedLayoutCount > 0
            ? 'saved-layout'
            : null;
    const autoPlacedReferenceLabel =
      authorPoseCount > 0
        ? (authorPoseRef.current?.matchedReferenceLabel ?? null)
        : savedLayoutCount > 0
          ? (savedLayoutRef.current?.selectedTemplate?.templateCharacterName ?? null)
          : null;
    const updatedProject = options.characters.createAdaptiveParts(
      graphicActions.length ? { ...createInput, graphicActions } : createInput,
      liveSnapshot,
    );
    const createdPartId = createInput.parts[0]?.partId;
    const createdCharacter =
      (createdPartId
        ? updatedProject.characters.find(
            (candidate) =>
              candidate.mode === 'adaptive-parts' &&
              candidate.parts.some((part) => part.partId === createdPartId),
          )
        : undefined) ?? updatedProject.characters.at(-1);
    if (!createdCharacter || createdCharacter.mode !== 'adaptive-parts') {
      return {
        ok: false,
        kind: 'character-create-failed',
        animationId: definition.id,
        definitionName: definition.name,
        collection,
        message: '角色未能写入角色库，请重试。',
      };
    }
    const postCreateOpenInstanceId = store.getProjectInstanceId();
    if (postCreateOpenInstanceId !== null) {
      getStoreAuthorPoseCache(store).delete(
        makeAuthorPoseCacheKey(
          liveSnapshot.projectRoot,
          liveSnapshot.project.id,
          postCreateOpenInstanceId,
          definition.id,
        ),
      );
    }
    return {
      ok: true,
      animationId: definition.id,
      characterId: createdCharacter.id,
      characterName: createdCharacter.name,
      partCount: createdCharacter.parts.length,
      autoPlacedCount,
      authorPosePlacedCount: authorPoseCount,
      savedLayoutPlacedCount: savedLayoutCount,
      availableSavedLayoutCount,
      autoPlacedOrigin,
      autoPlacedReferenceLabel,
      skipped: collection.skipped,
      warnings: [...collection.warnings, ...actionWarnings],
    };
  } catch (error) {
    return {
      ok: false,
      kind: 'character-create-failed',
      animationId: definition.id,
      definitionName: definition.name,
      collection,
      message: error instanceof Error ? error.message : '角色创建失败，请重试。',
    };
  }
}
