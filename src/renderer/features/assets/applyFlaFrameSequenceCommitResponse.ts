import type {
  FlaFrameSequenceCommitItem,
  FlaFrameSequenceCommitResponse,
} from '../../../shared/fla-frame-sequence-api';
import type { EditorProjectStore } from '../../stores/EditorProjectStore';
import { formatFlaFrameSequenceCommitResult } from '../../fla-import/formatFlaFrameSequenceCommitResult';
import { acknowledgeFlaCommit } from './flaCommitAcknowledgement';

export interface FlaFrameSequenceCommitUiOutcome {
  status: string;
  results: FlaFrameSequenceCommitItem[] | null;
  /** True when newly-created ImageAssets were applied to the editor store. */
  applied: boolean;
}

/**
 * Applies the authoritative result of a successful R2 sequence commit to the
 * single renderer Project store. Duplicate items are intentionally not added
 * as new assets; their deterministic frame-to-existing-asset mapping remains
 * available in `results`.
 */
export function applyFlaFrameSequenceCommitResponse(
  response: FlaFrameSequenceCommitResponse,
  store: EditorProjectStore,
): FlaFrameSequenceCommitUiOutcome {
  if (!response.ok) {
    return {
      status: response.error.message,
      results: null,
      applied: false,
    };
  }

  const importedAssets = response.result.items
    .filter((item) => item.status === 'imported')
    .map((item) => item.asset);

  const status = formatFlaFrameSequenceCommitResult(response);
  // Main records a successful sequence commit as one revision even when all
  // requested frames reuse existing assets. Acknowledging an empty asset list
  // in that case keeps the Renderer revision aligned without fabricating
  // assets or dirtying the Project. A project that did not change is not
  // acknowledged at all.
  const outcome =
    response.projectChanged || response.savedRevision !== response.baseRevision
      ? acknowledgeFlaCommit(store, {
          status,
          project: response.project,
          importedAssets,
          baseRevision: response.baseRevision,
          savedRevision: response.savedRevision,
        })
      : { status, applied: false };
  return {
    status: outcome.status,
    results: response.result.items,
    applied: importedAssets.length > 0,
  };
}
