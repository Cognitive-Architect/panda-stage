import type {
  AssetDeleteResponse,
  BatchAssetDeleteResponse,
  BatchAssetDeleteSkip,
} from '../../../shared/asset-delete-api';
import type { EditorProjectStore } from '../../stores/EditorProjectStore';

export interface AssetDeleteUiOutcome {
  applied: boolean;
  status: string;
  references: readonly { label: string; path: string }[];
}

export interface BatchAssetDeleteUiOutcome {
  applied: boolean;
  deletedAssetIds: readonly string[];
  skipped: readonly BatchAssetDeleteSkip[];
  status: string;
}

export function applyAssetDeleteResponse(
  response: AssetDeleteResponse,
  store: EditorProjectStore,
): AssetDeleteUiOutcome {
  if (!response.ok) {
    return {
      applied: false,
      status: response.error.message,
      references: response.error.references ?? [],
    };
  }
  const acknowledgement = store.applyAssetDelete(
    response.project,
    response.deletedAssetId,
    response.baseRevision,
    response.savedRevision,
  );
  return {
    applied: true,
    status:
      response.cleanupResidualPaths.length > 0
        ? `素材已从项目中删除，但有待清理文件：${response.cleanupResidualPaths.join('；')}`
        : acknowledgement === 'current'
          ? '素材文件、缩略图缓存和项目记录已同步删除。'
          : '素材已删除；删除期间产生的新编辑仍保持未保存状态。',
    references: [],
  };
}

export function applyBatchAssetDeleteResponse(
  response: BatchAssetDeleteResponse,
  store: EditorProjectStore,
): BatchAssetDeleteUiOutcome {
  if (!response.ok) {
    return {
      applied: false,
      deletedAssetIds: [],
      skipped: [],
      status: response.error.message,
    };
  }
  if (response.deletedAssetIds.length === 0) {
    return {
      applied: false,
      deletedAssetIds: [],
      skipped: response.skipped,
      status:
        response.skipped.length > 0
          ? `未删除素材：已跳过 ${response.skipped.length} 项（${response.skipped.map((s) => s.reason).join('；')}）`
          : '未删除任何素材。',
    };
  }
  const acknowledgement = store.applyAssetsBatchDelete(
    response.project,
    response.deletedAssetIds,
    response.baseRevision,
    response.savedRevision,
  );
  const skippedNote =
    response.skipped.length > 0 ? `，跳过 ${response.skipped.length} 项` : '';
  return {
    applied: true,
    deletedAssetIds: response.deletedAssetIds,
    skipped: response.skipped,
    status:
      response.cleanupResidualPaths.length > 0
        ? `已删除 ${response.deletedAssetIds.length} 项素材${skippedNote}，但有待清理文件：${response.cleanupResidualPaths.join('；')}`
        : acknowledgement === 'current'
          ? `已一次事务删除 ${response.deletedAssetIds.length} 项素材${skippedNote}。`
          : `已删除 ${response.deletedAssetIds.length} 项素材${skippedNote}；期间的新编辑保持未保存状态。`,
  };
}
