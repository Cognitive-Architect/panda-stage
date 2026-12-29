import type { FlaPartPreviewResponse } from '../../../shared/fla-part-preview-api';
import type { AnimationImportIR } from '../../../shared/fla-import-api';
import type { FlaRenderTarget } from '../../../shared/fla-static-snapshot-api';
import type { FlaWorkbenchCandidate } from '../../fla-import/fla-workbench-candidates';
import type {
  FlaGraphicInstanceCommitErrorCode,
  FlaGraphicInstanceCommitRequest,
  FlaGraphicInstanceCommitResponse,
} from '../../../shared/fla-graphic-instance-api';
import type {
  EditorProjectSnapshot,
  EditorProjectStore,
} from '../../stores/EditorProjectStore';

export class FlaGraphicImportError extends Error {
  constructor(readonly code: FlaGraphicInstanceCommitErrorCode | 'FULL_FRAME_CANCELLED' | 'OUTCOME_UNKNOWN', message: string) {
    super(message);
    this.name = 'FlaGraphicImportError';
  }
}

export type EditableFlaGraphicInstancePreview = Extract<
  FlaPartPreviewResponse,
  { ok: true; status: 'PREVIEW_READY'; capability: 'GRAPHIC_INSTANCES_READY' | 'EDITABLE_PARTS_READY' }
> & { sessionId: string; generation: number };

export type ImportFlaGraphicInstance = (
  preview: EditableFlaGraphicInstancePreview,
  unitId: string,
) => Promise<void | 'imported' | 'duplicate'>;

export type FlaGraphicInstanceCommitSuccess = Extract<
  FlaGraphicInstanceCommitResponse,
  { ok: true }
>;

export interface CommitFlaGraphicInstanceWithLeaseOptions {
  readonly store: EditorProjectStore;
  readonly snapshot: EditorProjectSnapshot;
  readonly openInstanceId: number;
  readonly preview: Pick<EditableFlaGraphicInstancePreview, 'sessionId' | 'planId' | 'generation' | 'poseIdentity'>;
  readonly unitId: string;
  readonly shotId?: string;
  readonly placement?: FlaGraphicInstanceCommitRequest['placement'];
  readonly insertNewInstance?: true;
  readonly confirmFullFrame?: (description: string) => Promise<boolean>;
  readonly partReplacement?: FlaGraphicInstanceCommitRequest['partReplacement'];
  readonly startTimeMs: number;
  readonly commandLabel: string;
  readonly staleSnapshotMessage: string;
  readonly mismatchedSessionMessage: string;
  readonly beforeCommit?: (snapshot: EditorProjectSnapshot) => Promise<void>;
  readonly commitGraphicInstance: (
    request: FlaGraphicInstanceCommitRequest,
  ) => Promise<FlaGraphicInstanceCommitResponse>;
}

/**
 * Shared leased Graphic-instance commit flow (C01-C, #1622): acquires the
 * Project operation lease, syncs Main, submits the Graphic commit, verifies the
 * returned session identity against the lease, settles EditorProjectStore via
 * `acceptSavedProjectCommand` / `markSaved`, and releases the lease.
 */
export async function commitFlaGraphicInstanceWithLease(
  options: CommitFlaGraphicInstanceWithLeaseOptions,
): Promise<FlaGraphicInstanceCommitSuccess> {
  const { store, snapshot, openInstanceId, preview, unitId } = options;
  if (
    !preview.sessionId ||
    !preview.generation ||
    !preview.planId ||
    !preview.poseIdentity
  ) {
    throw new FlaGraphicImportError('STALE_PLAN', 'FLA 对象预览已失效，请重新准备。');
  }

  const lease = store.acquireProjectOperationLease({
    projectRoot: snapshot.projectRoot,
    projectId: snapshot.project.id,
    revision: snapshot.revision,
    openInstanceId,
  });
  try {
    const submit = async (acceptFullFrame?: true) => {
      await options.beforeCommit?.(snapshot);
      if (store.getSnapshot() !== snapshot) {
        throw new FlaGraphicImportError(
          'STALE_PROJECT_REVISION',
          options.staleSnapshotMessage,
        );
      }
      return options.commitGraphicInstance({
        format: 'fla-graphic-instance-commit',
        version: 1,
        requestId: crypto.randomUUID(),
        projectRoot: snapshot.projectRoot,
        projectId: snapshot.project.id,
        baseRevision: snapshot.revision,
        openInstanceId,
        ...(options.shotId ? { shotId: options.shotId } : {}),
        ...(options.placement ? { placement: options.placement } : {}),
        ...(options.insertNewInstance ? { insertNewInstance: true as const } : {}),
        ...(options.partReplacement ? { partReplacement: options.partReplacement } : {}),
        ...(acceptFullFrame && { acceptFullFrame }),
        startTimeMs: options.startTimeMs,
        plan: {
          sessionId: preview.sessionId,
          planId: preview.planId,
          generation: preview.generation,
          poseIdentity: preview.poseIdentity,
          unitId,
        },
      }).catch(error => {
        throw new FlaGraphicImportError('OUTCOME_UNKNOWN', error instanceof Error ? error.message : '元件提交结果无法确认。');
      });
    };
    let response = await submit();
    if (!response.ok && response.error.code === 'FULL_FRAME_REQUIRED' && options.confirmFullFrame) {
      if (!await options.confirmFullFrame(response.error.message)) {
        throw new FlaGraphicImportError('FULL_FRAME_CANCELLED', '已保留原件，未采用整帧画面。');
      }
      response = await submit(true);
    }
    if (!response.ok) {
      throw new FlaGraphicImportError(response.error.code, response.error.message);
    }
    if (
      response.projectRoot !== lease.projectRoot ||
      response.projectId !== lease.projectId ||
      response.openInstanceId !== lease.openInstanceId ||
      response.baseRevision !== lease.revision
    ) {
      throw new FlaGraphicImportError(
        'OUTCOME_UNKNOWN',
        options.mismatchedSessionMessage,
      );
    }
    try {
      if (response.projectChanged) {
        store.acceptSavedProjectCommand(lease, response.project, response.savedRevision, options.commandLabel);
      } else {
        store.markSaved(response.project, response.savedRevision);
      }
    } catch (error) {
      throw new FlaGraphicImportError('OUTCOME_UNKNOWN', error instanceof Error ? error.message : '元件已经提交，但编辑器未能同步。');
    }
    return response;
  } finally {
    store.releaseProjectOperationLease(lease);
  }
}

export function createFlaGraphicInstanceWorkbenchCandidates(
  preview: EditableFlaGraphicInstancePreview,
  input: {
    sessionId: string;
    source: Pick<AnimationImportIR['source'], 'basename' | 'sha256'>;
    renderTargetId: FlaRenderTarget['renderTargetId'];
    previewUrls: Readonly<Record<string, string>>;
    focusedIdentityKey: string | null;
  },
): Extract<FlaWorkbenchCandidate, { kind: 'graphic' }>[] {
  const occurrences = preview.partPreviews.filter((part) =>
    part.sourceKind === 'graphic-symbol-occurrence',
  );
  const duplicateCounts = new Map<string, number>();
  for (const part of occurrences) {
    const label = part.sourceSymbolId ?? part.layerName;
    duplicateCounts.set(label, (duplicateCounts.get(label) ?? 0) + 1);
  }
  const occurrenceIndexes = new Map<string, number>();

  return occurrences.map((part) => {
    const baseLabel = part.sourceSymbolId ?? part.layerName;
    const occurrenceIndex = (occurrenceIndexes.get(baseLabel) ?? 0) + 1;
    occurrenceIndexes.set(baseLabel, occurrenceIndex);
    const displayLabel = duplicateCounts.get(baseLabel)! > 1
      ? `${baseLabel} · ${occurrenceIndex}`
      : baseLabel;
    const identityKey = JSON.stringify([
      input.sessionId,
      preview.planId,
      preview.generation,
      preview.poseIdentity,
      part.sourceAddress,
      part.occurrenceId,
      part.adapterIdentity,
      part.sourceSymbolId,
      part.sourceDefinitionFrameCount,
    ]);
    const previewUrl = input.previewUrls[part.unitId];
    const importable = part.graphicInstanceImportable === true;
    const searchText = [
      baseLabel,
      displayLabel,
      part.layerName,
      part.sourceAddress,
      part.sourceSymbolId,
      part.occurrenceId,
      part.adapterIdentity,
      part.sourceDefinitionFrameCount === null ? '' : String(part.sourceDefinitionFrameCount),
    ].filter(Boolean).join(' ').toLocaleLowerCase('en-US');

    return {
      id: part.unitId,
      identityKey,
      kind: 'graphic',
      displayLabel,
      searchText,
      source: {
        sessionId: input.sessionId,
        basename: input.source.basename,
        sha256: input.source.sha256,
      },
      preview: {
        status: 'verified',
        verified: true,
        bindingKey: identityKey,
        ...(previewUrl ? { previewUrl } : {}),
        sha256: part.image.sha256,
      },
      supported: importable,
      blank: false,
      unscanned: false,
      selectable: importable,
      focused: identityKey === input.focusedIdentityKey,
      checked: false,
      provenance: {
        renderTargetId: input.renderTargetId,
        targetKind: 'scene',
        selectedFrameIndex: 0,
        frameCount: part.sourceDefinitionFrameCount,
        sourceSymbolId: part.sourceSymbolId,
        sourceAddress: part.sourceAddress,
        occurrenceId: part.occurrenceId,
        adapterIdentity: part.adapterIdentity,
        layerName: part.layerName,
      },
      operation: {
        kind: 'graphic',
        sessionId: input.sessionId,
        sourceSha256: input.source.sha256,
        planId: preview.planId,
        generation: preview.generation,
        poseIdentity: preview.poseIdentity,
        unitId: part.unitId,
      },
    };
  });
}
