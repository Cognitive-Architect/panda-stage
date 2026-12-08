import type { Asset, Project } from '../../../domain';
import type { EditorProjectStore } from '../../stores/EditorProjectStore';

/**
 * Single acknowledgement path for a confirmed FLA commit (C01-C, #1622).
 *
 * Every FLA commit response carries the authoritative saved Project, the
 * revision it was based on and the revision it produced. The renderer handed
 * that to `EditorProjectStore.applyAssetImport` in three slightly different
 * ways; two of them warned the user when the editor had already moved on and
 * one silently dropped the warning. This helper owns the hand-off and the
 * stale-editing warning, so all FLA receipts report the same fact the same way.
 *
 * It does not own commit eligibility, revision reconciliation or History: the
 * store remains the authority for those.
 */
export interface FlaCommitUiOutcome {
  readonly status: string;
  readonly applied: boolean;
}

export interface FlaCommitAcknowledgement {
  /** User-facing status describing what the commit produced. */
  readonly status: string;
  readonly project: Project;
  readonly importedAssets: readonly Asset[];
  readonly baseRevision: number;
  readonly savedRevision: number;
}

export function acknowledgeFlaCommit(
  store: EditorProjectStore,
  commit: FlaCommitAcknowledgement,
): FlaCommitUiOutcome {
  const acknowledgement = store.applyAssetImport(
    commit.project,
    commit.importedAssets,
    commit.baseRevision,
    commit.savedRevision,
  );
  return {
    status:
      acknowledgement === 'current'
        ? commit.status
        : `导入已保存，但期间存在新的编辑；${commit.status}`,
    applied: true,
  };
}
