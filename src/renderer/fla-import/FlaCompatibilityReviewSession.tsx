import { X } from 'lucide-react';
import { DecorativeIcon } from '../ui';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { FlaInspectionResponse } from '../../shared/fla-import-api';
import type { FlaAssetCommitResponse } from '../../shared/fla-asset-commit-api';
import type { FlaRenderableTargetCatalogEntry, FlaRenderTarget, FlaStaticSnapshotCommitResponse } from '../../shared/fla-static-snapshot-api';
import type { FlaFrameSequenceCommitResponse } from '../../shared/fla-frame-sequence-api';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { reviewMedia } from './fla-review';
import {
  createFlaWorkbenchCandidateSelection,
  createFlaWorkbenchCandidates,
  formatFlaSingleModeSummary,
  focusFlaWorkbenchCandidate,
  flaWorkbenchSnapshotIdentityKey,
  sortFlaWorkbenchCandidates,
  type FlaWorkbenchCandidate,
} from './fla-workbench-candidates';
import {
  isFlaInspectionUserCancelled,
  subscribeToFlaInspection,
  type FlaInspectionOperation,
} from './fla-inspection-lifecycle';
import { FlaSourceFrameSuggestions } from './FlaSourceFrameSuggestions';
import { FlaStaticSnapshotReview } from './FlaStaticSnapshotReview';
import { FlaSoundReview } from './FlaSoundReview';
import { FlaVideoReview } from './FlaVideoReview';
import type { AssetImportResponse } from '../../shared/asset-import-api';
import type { FlaSoundTimelineImportResponse } from '../../shared/fla-sound-api';
import { FlaFrameSequenceReview } from './FlaFrameSequenceReview';
import type { FlaStageGImportKind, FlaStageGTerminalState } from './FlaStageGTerminal';
import { FlaStageAInspecting } from './FlaStageAInspecting';
import { FlaStageF3Blocked } from './FlaStageF';
import { FlaUnifiedWorkbench, type FlaUnifiedWorkbenchProgress } from './FlaUnifiedWorkbench';
import { FlaGraphicInstanceWorkbench } from './FlaGraphicInstanceWorkbench';
import type { ImportFlaGraphicInstance } from '../features/fla-import/fla-graphic-instance-import';
import type {
  CreateAdaptiveCharacterFromGraphic,
  CreateAdaptiveCharacterFromGraphicResult,
} from '../features/fla-import/createAdaptiveCharacterFromGraphic';
import {
  describeFlaUnifiedCandidate,
  flaUnifiedCandidateSelectionKey,
  runFlaUnifiedImport,
  type FlaUnifiedImportItem,
  type FlaUnifiedImportReceipt,
  type FlaUnifiedImportRunner,
} from './fla-unified-import';
import {
  newSelectableFlaUnifiedCandidates,
  reconcileFlaUnifiedSelection,
} from './fla-unified-workbench-selection';

interface FlaCompatibilityReviewSessionProps {
  inspection: FlaInspectionOperation;
  snapshot: EditorProjectSnapshot | null;
  onClose: () => void;
  onCommit?: (response: FlaAssetCommitResponse) => void;
  onSoundImported?: (response: AssetImportResponse) => Promise<void>;
  onSceneSoundTimelineImported?: (response: FlaSoundTimelineImportResponse) => void;
  onSnapshotImported?: (response: FlaStaticSnapshotCommitResponse) => void;
  onSequenceImported?: (response: FlaFrameSequenceCommitResponse) => void;
  onImportGraphicInstance?: ImportFlaGraphicInstance;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onGraphicCharacterCreated?(
    result: Extract<CreateAdaptiveCharacterFromGraphicResult, { ok: true }>,
  ): void;
  graphicImportDisabledReason: string | null;
}

type SessionPhase =
  | 'inspecting'
  | 'ready'
  | 'committing'
  | 'error';

export function FlaCompatibilityReviewSession({
  inspection,
  snapshot,
  onClose,
  onCommit,
  onSoundImported,
  onSceneSoundTimelineImported,
  onSnapshotImported,
  onSequenceImported,
  onImportGraphicInstance,
  onCreateCharacterFromGraphic,
  onGraphicCharacterCreated,
  graphicImportDisabledReason,
}: FlaCompatibilityReviewSessionProps): React.JSX.Element {
  const [phase, setPhase] = useState<SessionPhase>('inspecting');
  const [response, setResponse] = useState<FlaInspectionResponse | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [rasterSelection, setRasterSelection] = useState(createFlaWorkbenchCandidateSelection);
  const [viewportCandidateIdentities, setViewportCandidateIdentities] = useState<readonly string[]>([]);
  const [snapshotCandidates, setSnapshotCandidates] = useState<readonly FlaWorkbenchCandidate[]>([]);
  const [sourceSequenceStart, setSourceSequenceStart] = useState<{ renderTargetId: string; frameIndex: number }>();
  const sourceFrameDisclosure = useRef(new Map<string, boolean>());
  const [onDemandEntries, setOnDemandEntries] = useState<readonly FlaRenderableTargetCatalogEntry[]>([]);
  const [sequenceCandidates, setSequenceCandidates] = useState<readonly FlaWorkbenchCandidate[]>([]);
  const [focusedCandidateIdentityKey, setFocusedCandidateIdentityKey] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [catalogProgress, setCatalogProgress] = useState<FlaUnifiedWorkbenchProgress>({
    phase: 'loading', completed: 0, total: 0, omittedCandidateCount: 0,
  });
  const [checkedCandidates, setCheckedCandidates] = useState<Map<string, FlaUnifiedImportItem>>(() => new Map());
  const [importReceipt, setImportReceipt] = useState<FlaUnifiedImportReceipt | null>(null);
  const [unifiedImportRunning, setUnifiedImportRunning] = useState(false);
  const [unifiedImportKind, setUnifiedImportKind] = useState<FlaStageGImportKind>('mixed');
  const [stopAfterCurrentAvailable, setStopAfterCurrentAvailable] = useState(false);
  const [stopAfterCurrentRequested, setStopAfterCurrentRequested] = useState(false);
  const [importRunnerRevision, setImportRunnerRevision] = useState(0);
  const [reviewRoute, setReviewRoute] = useState<'assets' | 'graphic' | 'sound' | 'video'>('assets');
  const [graphicInstanceImporting, setGraphicInstanceImporting] = useState(false);
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const recoveryRequiredRef = useRef(false);
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const requireRecovery = useCallback((message?: string) => {
    recoveryRequiredRef.current = true;
    setRecoveryRequired(true);
    if (message) setRecoveryMessage(message);
  }, []);
  const mediaWriteRef = useRef(false);
  const updateMediaImporting = useCallback((importing: boolean): boolean => {
    if (importing && (recoveryRequiredRef.current || mediaWriteRef.current ||
        graphicImportRunningRef.current || unifiedImportRunningRef.current)) return false;
    mediaWriteRef.current = importing;
    setPhase(importing ? 'committing' : 'ready');
    return true;
  }, []);
  const [rasterPreviewRequest, setRasterPreviewRequest] = useState<{ sessionId: string; mediaId: string } | null>(null);
  const [rasterPreview, setRasterPreview] = useState<{ mediaId: string; url?: string } | null>(null);
  const [thumbnailUrls, setThumbnailUrls] = useState<Readonly<Record<string, string>>>({});
  const [snapshotWorkInProgress, setSnapshotWorkInProgress] = useState(false);
  const [sequenceWorkInProgress, setSequenceWorkInProgress] = useState(false);
  const [renderTerminalState, setRenderTerminalState] = useState<FlaStageGTerminalState>('active');
  const snapshotImportRunnerRef = useRef<FlaUnifiedImportRunner | null>(null);
  const sequenceImportRunnerRef = useRef<FlaUnifiedImportRunner | null>(null);
  const cancelAfterCurrentRef = useRef(false);
  const unifiedImportRunningRef = useRef(false);
  const graphicImportRunningRef = useRef(false);

  useEffect(() => {
    return subscribeToFlaInspection(
      inspection,
      (nextResponse) => {
        if (isFlaInspectionUserCancelled(nextResponse)) {
          // Native picker cancellation is a clean dismissal, not a failed
          // inspection.  Do not briefly mount F3 or expose its diagnostics.
          onClose();
          return;
        }
        setResponse(nextResponse);
        if (nextResponse.ok) {
          setThumbnailUrls({});
          setSessionId(nextResponse.sessionId);
          setRasterSelection(createFlaWorkbenchCandidateSelection());
          setSnapshotCandidates([]);
          setOnDemandEntries([]);
          setSourceSequenceStart(undefined);
          setSequenceCandidates([]);
          setFocusedCandidateIdentityKey(null);
          setSearchText('');
          setSelectedOnly(false);
          setCatalogProgress({ phase: 'loading', completed: 0, total: 0, omittedCandidateCount: 0 });
          setCheckedCandidates(new Map());
          setImportReceipt(null);
          setReviewRoute('assets');
          setSnapshotWorkInProgress(true);
          setSequenceWorkInProgress(true);
          setRenderTerminalState('active');
          setPhase('ready');
        } else {
          setPhase('error');
        }
      },
      (error: unknown) => {
        setResponse({
          ok: false,
          error: {
            code: 'PARSER_CRASH',
            message: error instanceof Error ? error.message : 'FLA inspection failed',
          },
        });
        setPhase('error');
      },
    );
  }, [inspection]);

  const ir = response?.ok ? response.ir : null;
  const structureOnly = ir?.media.some((media) => !media.payload) ?? false;
  const checkedCandidateKeys = useMemo(
    () => new Set(checkedCandidates.keys()),
    [checkedCandidates],
  );
  const selectedUnifiedItems = useMemo(
    () => [...checkedCandidates.values()],
    [checkedCandidates],
  );
  const reviewItems = useMemo(
    () => (ir ? reviewMedia(ir, snapshot?.project.assets ?? []) : []),
    [ir, snapshot],
  );
  const rasterCandidates = useMemo(
    () => ir && sessionId
      ? createFlaWorkbenchCandidates({
          context: { sessionId, source: ir.source },
          rasterMedia: reviewItems.map(({ media }) => media),
          rasterThumbnailUrls: rasterPreview?.url
            ? { ...thumbnailUrls, [rasterPreview.mediaId]: rasterPreview.url }
            : thumbnailUrls,
          rasterPreviewPendingId: rasterPreviewRequest && !rasterPreview ? rasterPreviewRequest.mediaId : undefined,
          rasterPreviewFailedId: rasterPreview && !rasterPreview.url ? rasterPreview.mediaId : undefined,
          selection: rasterSelection,
        })
          .filter((candidate) => candidate.kind === 'raster')
          .map((candidate) => ({
            ...candidate,
            checked: checkedCandidateKeys.has(flaUnifiedCandidateSelectionKey(candidate)),
          }))
      : [],
    [checkedCandidateKeys, ir, rasterPreview, rasterPreviewRequest, rasterSelection, reviewItems, sessionId, thumbnailUrls],
  );
  const visibleSequenceCandidates = useMemo(
    () => sequenceCandidates.filter((candidate): candidate is Extract<FlaWorkbenchCandidate, { kind: 'sequence' }> =>
      candidate.kind === 'sequence' && candidate.provenance.frameCount > 1,
    ),
    [sequenceCandidates],
  );
  const unifiedCandidates = useMemo(
    () => sortFlaWorkbenchCandidates([
      ...rasterCandidates,
      ...snapshotCandidates,
      ...visibleSequenceCandidates,
    ]).map((candidate) => ({
      ...candidate,
      checked: checkedCandidateKeys.has(flaUnifiedCandidateSelectionKey(candidate)),
      focused: candidate.identityKey === focusedCandidateIdentityKey,
    })),
    [checkedCandidateKeys, focusedCandidateIdentityKey, rasterCandidates, snapshotCandidates, visibleSequenceCandidates],
  );
  const onDemandKeys = useMemo(() => new Set(sessionId && ir
    ? onDemandEntries.map(entry => flaWorkbenchSnapshotIdentityKey({ sessionId, source: ir.source }, entry))
    : []), [sessionId, ir, onDemandEntries]);
  const mainSceneRenderTargetId = useMemo(() => {
    const candidate = snapshotCandidates.find((item) =>
      item.kind === 'snapshot' &&
      item.provenance.targetKind === 'scene' &&
      item.provenance.sourceTimelineIndex === 0,
    );
    return candidate?.kind === 'snapshot' ? candidate.provenance.renderTargetId : null;
  }, [snapshotCandidates]);
  const selectedCount = checkedCandidates.size;
  const focusedCandidate = unifiedCandidates.find((candidate) =>
    candidate.identityKey === focusedCandidateIdentityKey,
  ) ?? null;
  const focusedRenderTargetId = focusedCandidate && focusedCandidate.kind !== 'raster'
    ? focusedCandidate.provenance.renderTargetId
    : null;
  const focusedSnapshotCandidate = focusedCandidate?.kind === 'snapshot'
    ? focusedCandidate
    : focusedCandidate?.kind === 'sequence'
      ? unifiedCandidates.find((candidate) => candidate.kind === 'snapshot' &&
        candidate.provenance.renderTargetId === focusedRenderTargetId) ?? null
      : null;
  const focusedSequenceCandidate = focusedCandidate?.kind === 'sequence'
    ? focusedCandidate
    : focusedCandidate?.kind === 'snapshot' && !onDemandKeys.has(focusedCandidate.identityKey) &&
        focusedCandidate.operation.target.frameCount > 1
      ? visibleSequenceCandidates.find((candidate) => candidate.provenance.renderTargetId === focusedRenderTargetId) ?? null
      : null;
  const showSnapshotPreview = Boolean(focusedSnapshotCandidate &&
    !(focusedCandidate?.kind === 'sequence' && focusedCandidate.selectable) &&
    !(focusedCandidate?.kind === 'sequence' && ((!focusedCandidate.supported && !focusedCandidate.unscanned) || focusedCandidate.blank || focusedCandidate.preview.status === 'error')));
  const showSequencePreview = Boolean(focusedSequenceCandidate && (focusedSequenceCandidate.supported || focusedSequenceCandidate.unscanned) && !focusedSequenceCandidate.blank &&
    !(focusedCandidate?.kind === 'sequence' && focusedCandidate.preview.status === 'error'));
  const showGeneratedSequencePreview = focusedCandidate?.kind === 'sequence' && focusedCandidate.selectable;
  const selectionLocked = unifiedImportRunning || graphicInstanceImporting || recoveryRequired;
  const newEligibleCandidates = useMemo(() => {
    return newSelectableFlaUnifiedCandidates(unifiedCandidates, searchText);
  }, [searchText, unifiedCandidates]);

  useEffect(() => {
    if (unifiedCandidates.length === 0 || catalogProgress.phase === 'loading') return;
    if (focusedCandidateIdentityKey && (onDemandKeys.has(focusedCandidateIdentityKey) || unifiedCandidates.some((candidate) =>
      candidate.identityKey === focusedCandidateIdentityKey,
    ))) return;
    setFocusedCandidateIdentityKey(unifiedCandidates[0]?.identityKey ?? null);
  }, [catalogProgress.phase, focusedCandidateIdentityKey, onDemandKeys, unifiedCandidates]);

  useEffect(() => {
    if (!ir) return undefined;
    const created: Record<string, string> = {};
    if (typeof URL.createObjectURL === 'function') {
      for (const media of ir.media) {
        if (!media.payload) continue;
        const bytes = media.payload.bytes.slice();
        const blob = new Blob([bytes.buffer as ArrayBuffer], {
          type: media.payload.mimeType,
        });
        created[media.id] = URL.createObjectURL(blob);
      }
    }
    setThumbnailUrls(created);
    return () => {
      for (const url of Object.values(created)) URL.revokeObjectURL(url);
    };
  }, [ir]);

  useEffect(() => {
    if (!rasterPreviewRequest || rasterPreviewRequest.sessionId !== sessionId) return;
    const { mediaId } = rasterPreviewRequest;
    let disposed = false;
    let previewUrl: string | undefined;
    setRasterPreview(null);
    void (async () => {
      try {
        const result = await window.pandaStage.fla.previewRaster(sessionId, mediaId);
        if (disposed) return;
        if (!result.ok) throw new Error(result.error.message);
        const bytes = new Uint8Array(result.payload.bytes);
        previewUrl = URL.createObjectURL(new Blob([bytes], { type: result.payload.mimeType }));
        setRasterPreview({ mediaId, url: previewUrl });
      } catch {
        if (!disposed) setRasterPreview({ mediaId });
      }
    })();
    return () => {
      disposed = true;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [rasterPreviewRequest, sessionId]);

  const registerImportRunner = useCallback((
    kind: 'snapshot' | 'sequence',
    runner: FlaUnifiedImportRunner | null,
  ): void => {
    const target = kind === 'snapshot' ? snapshotImportRunnerRef : sequenceImportRunnerRef;
    const wasAvailable = target.current !== null;
    target.current = runner;
    if (wasAvailable !== (runner !== null)) {
      setImportRunnerRevision((current) => current + 1);
    }
  }, []);
  const registerSnapshotImportRunner = useCallback(
    (runner: FlaUnifiedImportRunner | null): void => registerImportRunner('snapshot', runner),
    [registerImportRunner],
  );
  const registerSequenceImportRunner = useCallback(
    (runner: FlaUnifiedImportRunner | null): void => registerImportRunner('sequence', runner),
    [registerImportRunner],
  );
  const toggleUnifiedCandidate = useCallback((item: FlaUnifiedImportItem, checked: boolean): void => {
    if (unifiedImportRunningRef.current) return;
    setCheckedCandidates((current) => {
      const next = new Map(current);
      if (checked) next.set(item.key, item);
      else next.delete(item.key);
      return next;
    });
  }, []);
  const checkUnifiedCandidates = useCallback((items: readonly FlaUnifiedImportItem[]): void => {
    if (unifiedImportRunningRef.current) return;
    setCheckedCandidates((current) => {
      const next = new Map(current);
      for (const item of items) next.set(item.key, item);
      return next;
    });
  }, []);
  const clearUnifiedCandidates = useCallback((keys: readonly string[]): void => {
    if (unifiedImportRunningRef.current) return;
    const keysToClear = new Set(keys);
    setCheckedCandidates((current) => new Map([...current].filter(([key]) => !keysToClear.has(key))));
  }, []);
  const focusUnifiedCandidate = (candidate: FlaWorkbenchCandidate): void => {
    if (unifiedImportRunningRef.current) return;
    setImportReceipt((current) => current &&
      (current.partial || current.counts.failed > 0 || current.warnings.length > 0)
      ? current
      : null);
    setFocusedCandidateIdentityKey(candidate.identityKey);
    if (candidate.kind === 'raster') {
      setRasterSelection((current) => focusFlaWorkbenchCandidate(current, candidate.id));
      if (structureOnly && sessionId) setRasterPreviewRequest({ sessionId, mediaId: candidate.id });

    }
  };
  const sourceSequence = (target: FlaRenderTarget) => visibleSequenceCandidates.find(candidate =>
    candidate.operation.target.kind === target.kind &&
    candidate.operation.target.sourceLibraryItemName === target.sourceLibraryItemName &&
    candidate.operation.target.sourceTimelineIndex === target.sourceTimelineIndex);
  const startSourceSequence = (target: FlaRenderTarget, frameIndex: number): void => {
    const sequence = sourceSequence(target);
    if (!sequence || (!sequence.supported && !sequence.unscanned) || selectionLocked) return;
    setSourceSequenceStart({ renderTargetId: sequence.operation.target.renderTargetId, frameIndex });
    focusUnifiedCandidate(sequence);
  };
  const focusSourceFrame = (target: FlaRenderTarget, frame: number, suggestedFrameName?: string): void => {
    if (!ir || !sessionId || selectionLocked || !Number.isInteger(frame) || frame < 0 || frame >= target.frameCount) return;
    const existing = snapshotCandidates.find(candidate => candidate.kind === 'snapshot' &&
      candidate.provenance.targetKind === target.kind &&
      candidate.provenance.sourceLibraryItemName === target.sourceLibraryItemName &&
      candidate.provenance.sourceTimelineIndex === target.sourceTimelineIndex &&
      candidate.provenance.selectedFrameIndex === frame);
    const renderTargetId = existing?.kind === 'snapshot' ? existing.provenance.renderTargetId
      : sourceSequence(target)?.operation.target.renderTargetId ?? target.renderTargetId;
    const entry: FlaRenderableTargetCatalogEntry = {
      target: {
        ...target, renderTargetId, selectedFrameIndex: frame, suggestedFrameName,
        userLabel: target.kind === 'scene'
          ? `${target.userLabel.replace(/ · 第 \d+ 帧$/u, '')} · 第 ${frame + 1} 帧`
          : target.userLabel,
      },
      previewSupported: false,
      unchecked: true,
      isBlank: false,
      catalogRole: existing?.catalogRole ?? (target.kind === 'scene' ? 'scene' : 'graphic-state'),
    };
    const context = { sessionId, source: ir.source };
    const key = flaWorkbenchSnapshotIdentityKey(context, entry);
    const pinnedKeys = new Set([...checkedCandidates.values()].map(item => item.identityKey));
    setOnDemandEntries(current => {
      const others = current.filter(item => flaWorkbenchSnapshotIdentityKey(context, item) !== key);
      const pinned = others.filter(item => pinnedKeys.has(flaWorkbenchSnapshotIdentityKey(context, item)));
      const recent = others.filter(item => !pinnedKeys.has(flaWorkbenchSnapshotIdentityKey(context, item))).slice(-15);
      return [...pinned, ...recent, entry];
    });
    setFocusedCandidateIdentityKey(key);
  };
  const selectCurrentResults = (): void => {
    if (selectionLocked || selectedOnly || newEligibleCandidates.length === 0) return;
    checkUnifiedCandidates(newEligibleCandidates.map(describeFlaUnifiedCandidate));
  };
  const clearAllUnifiedCandidates = (): void => {
    if (selectionLocked) return;
    setCheckedCandidates(new Map());
    setSelectedOnly(false);
  };
  const reconcileUnifiedCandidates = useCallback((
    kind: 'raster' | 'snapshot' | 'sequence',
    currentSelectableKeys: ReadonlySet<string>,
  ): void => {
    setCheckedCandidates((current) => reconcileFlaUnifiedSelection(current, kind, currentSelectableKeys));
  }, []);
  const currentRasterSelectableKeys = useMemo(
    () => new Set(rasterCandidates.filter((candidate) => candidate.selectable).map(flaUnifiedCandidateSelectionKey)),
    [rasterCandidates],
  );
  useEffect(() => {
    reconcileUnifiedCandidates('raster', currentRasterSelectableKeys);
  }, [currentRasterSelectableKeys, reconcileUnifiedCandidates]);
  useEffect(() => {
    setCheckedCandidates(new Map());
    setImportReceipt(null);
    setRasterPreviewRequest(null);
    setRasterPreview(null);
  }, [sessionId, ir?.source.sha256]);

  const rasterImportRunner = useCallback<FlaUnifiedImportRunner>(async (
    items,
    currentSnapshot,
    shouldCancel,
  ) => {
    const candidatesByKey = new Map(rasterCandidates.map((candidate) => [
      flaUnifiedCandidateSelectionKey(candidate),
      candidate,
    ]));
    const selected = items.map((item) => ({ item, candidate: candidatesByKey.get(item.key) }));
    const staleSelection = selected.some(({ item, candidate }) => item.kind !== 'raster' || candidate?.kind !== 'raster');
    if (staleSelection) {
      return {
        items: items.map((item) => ({
          ...item,
          status: 'failed' as const,
          message: '位图候选身份已变化；请重新检查并明确选择后再导入。',
        })),
        snapshot: currentSnapshot,
        stopFollowingRoutes: true,
      };
    }
    if (shouldCancel()) {
      return {
        items: items.map((item) => ({ ...item, status: 'not-attempted' as const, message: '已取消后续导入，此项未尝试。' })),
        snapshot: currentSnapshot,
        cancelled: true,
      };
    }
    const selectedCandidates = selected.flatMap(({ candidate }) => candidate?.kind === 'raster' ? [candidate] : []);
    const selectedMediaIds = selectedCandidates.map((candidate) => candidate.operation.mediaId);
    if (selectedMediaIds.length === 0 || new Set(selectedMediaIds).size !== selectedMediaIds.length) {
      return {
        items: items.map((item) => ({ ...item, status: 'failed' as const, message: '位图选择为空或包含重复身份，未提交。' })),
        snapshot: currentSnapshot,
        stopFollowingRoutes: true,
      };
    }

    try {
      const response = await window.pandaStage.fla.commitSelected({
        format: 'fla-raster-commit',
        version: 1,
        projectRoot: currentSnapshot.projectRoot,
        project: currentSnapshot.project,
        baseRevision: currentSnapshot.revision,
        sessionId: selectedCandidates[0]!.operation.sessionId,
        source: {
          basename: selectedCandidates[0]!.source.basename,
          sha256: selectedCandidates[0]!.operation.sourceSha256,
        },
        selectedMediaIds,
        selectedCount: selectedMediaIds.length,
        confirmed: true,
      });
      if (response.ok && response.status === 'cancelled') {
        return {
          items: items.map((item) => ({ ...item, status: 'not-attempted' as const, message: '导入操作已取消，此项未提交。' })),
          snapshot: currentSnapshot,
          cancelled: true,
        };
      }
      if (!response.ok) {
        const errorSnapshot = response.error.currentProject && response.error.currentRevision !== undefined
          ? { ...currentSnapshot, project: response.error.currentProject, revision: response.error.currentRevision }
          : currentSnapshot;
        return {
          items: items.map((item) => ({ ...item, status: 'failed' as const, message: response.error.message })),
          snapshot: errorSnapshot,
          stopFollowingRoutes: true,
          requiresRecovery: response.error.code === 'ROLLBACK_FAILED' || Boolean(response.error.residualPaths?.length),
        };
      }

      const resultsByMediaId = new Map(response.results.map((result) => [result.mediaId, result]));
      let storeSyncFailed = false;
      try {
        onCommit?.(response);
      } catch {
        storeSyncFailed = true;
      }
      const resultItems = selected.map(({ item, candidate }) => {
        const mediaId = candidate?.kind === 'raster' ? candidate.operation.mediaId : '';
        const result = resultsByMediaId.get(mediaId);
        if (!result) {
          return { ...item, status: 'failed' as const, message: '主进程没有返回此位图的结果；请检查素材库后再处理。' };
        }
        return {
          ...item,
          status: result.status,
          baseRevision: response.baseRevision,
          savedRevision: response.savedRevision,
          importedAssetCount: result.status === 'imported' ? 1 : 0,
          duplicateAssetCount: result.status === 'duplicate' ? 1 : 0,
          ...(storeSyncFailed ? { message: '项目已提交，但界面状态同步失败；请返回素材库核对，勿重复导入。' } : {}),
        };
      });
      return {
        items: resultItems,
        snapshot: { ...currentSnapshot, project: response.project, revision: response.savedRevision },
        ...(storeSyncFailed ? {
          warnings: ['位图已保存到项目，但素材库界面状态未能同步；已停止后续路由。'],
          requiresRecovery: true,
          stopFollowingRoutes: true,
        } : {}),
        ...(selectedMediaIds.some((id) => !resultsByMediaId.has(id)) ? { requiresRecovery: true } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : '位图导入结果无法确认。';
      return {
        items: items.map((item) => ({ ...item, status: 'failed' as const, message })),
        snapshot: currentSnapshot,
        warnings: ['位图提交结果无法确认；为避免重复写入，已停止后续路由。请检查素材库。'],
        requiresRecovery: true,
        stopFollowingRoutes: true,
      };
    }
  }, [onCommit, rasterCandidates]);

  const canImportItems = useCallback((items: readonly FlaUnifiedImportItem[]): boolean => {
    if (
      !snapshot ||
      recoveryRequired || recoveryRequiredRef.current ||
      items.length === 0 ||
      unifiedImportRunning ||
      graphicInstanceImporting ||
      unifiedImportRunningRef.current ||
      graphicImportRunningRef.current ||
      snapshotWorkInProgress ||
      sequenceWorkInProgress ||
      renderTerminalState !== 'active'
    ) return false;
    return items.every((item) => item.kind === 'raster' ||
      (item.kind === 'snapshot' && snapshotImportRunnerRef.current !== null) ||
      (item.kind === 'sequence' && sequenceImportRunnerRef.current !== null));
  }, [graphicInstanceImporting, importRunnerRevision, recoveryRequired, renderTerminalState, snapshot, snapshotWorkInProgress, sequenceWorkInProgress, unifiedImportRunning]);
  const hasEligibleSelection = unifiedCandidates.some(candidate => candidate.checked && candidate.selectable);
  const canImportSelected = hasEligibleSelection && canImportItems(selectedUnifiedItems);
  const focusedSingleCandidate = selectedCount === 0 && focusedCandidate?.selectable &&
    (focusedCandidate.kind === 'raster' || focusedCandidate.kind === 'snapshot')
    ? focusedCandidate
    : null;
  const focusedSingleItem = focusedSingleCandidate
    ? describeFlaUnifiedCandidate(focusedSingleCandidate)
    : null;
  const canImportFocused = focusedSingleItem ? canImportItems([focusedSingleItem]) : false;
  const focusedSequenceItem = selectedCount === 0 && focusedCandidate?.kind === 'sequence' && focusedSequenceCandidate?.selectable
    ? describeFlaUnifiedCandidate(focusedSequenceCandidate)
    : null;
  const canImportFocusedSequence = focusedSequenceItem
    ? canImportItems([focusedSequenceItem])
    : false;
  const singleModeSummary = formatFlaSingleModeSummary(
    focusedCandidate,
    focusedSequenceCandidate,
    ir?.document.frameRate,
  );

  const runImportAction = async (
    requestedItems: readonly FlaUnifiedImportItem[] = selectedUnifiedItems,
  ): Promise<void> => {
    const items = [...requestedItems];
    if (!snapshot || !canImportItems(items) || mediaWriteRef.current || unifiedImportRunningRef.current || graphicImportRunningRef.current) return;
    cancelAfterCurrentRef.current = false;
    unifiedImportRunningRef.current = true;
    const hasAnimation = items.some((item) => item.kind === 'sequence');
    const hasImage = items.some((item) => item.kind !== 'sequence');
    setUnifiedImportKind(hasAnimation ? (hasImage ? 'mixed' : 'animation') : 'image');
    setStopAfterCurrentAvailable(false);
    setStopAfterCurrentRequested(false);
    setImportReceipt(null);
    setUnifiedImportRunning(true);
    setPhase('committing');
    try {
      const receipt = await runFlaUnifiedImport({
        items,
        snapshot,
        runners: {
          raster: rasterImportRunner,
          ...(snapshotImportRunnerRef.current ? { snapshot: snapshotImportRunnerRef.current } : {}),
          ...(sequenceImportRunnerRef.current ? { sequence: sequenceImportRunnerRef.current } : {}),
        },
        shouldCancel: () => cancelAfterCurrentRef.current,
        onStopActionAvailabilityChange: setStopAfterCurrentAvailable,
      });
      if (receipt.requiresRecovery) requireRecovery();
      setImportReceipt(receipt);
      const unavailableSnapshots = new Set(unifiedCandidates.filter(candidate =>
        candidate.kind === 'snapshot' && candidate.discovered && !candidate.selectable,
      ).map(flaUnifiedCandidateSelectionKey));
      setCheckedCandidates(current => receipt.requiresRecovery ? new Map() : new Map(
        [...current].filter(([key]) => unavailableSnapshots.has(key)),
      ));
      setSelectedOnly(false);
    } catch (error) {
      const message = error instanceof Error
        ? `导入结果无法确认：${error.message}`
        : '导入结果无法确认；请检查素材库后再处理。';
      requireRecovery();
      const itemsWithFailure = items.map((item) => ({ ...item, status: 'failed' as const, message }));
      setImportReceipt({
        selectedCount: items.length,
        items: itemsWithFailure,
        counts: {
          imported: 0,
          duplicate: 0,
          failed: items.length,
          notAttempted: 0,
          importedAssets: 0,
          duplicateAssets: 0,
        },
        partial: true,
        requiresRecovery: true,
        cancelled: false,
        warnings: ['导入结果无法确认；为避免重复写入，已清除本次勾选，请先检查素材库。'],
        snapshot,
      });
      setCheckedCandidates(new Map());
      setSelectedOnly(false);
    } finally {
      unifiedImportRunningRef.current = false;
      setUnifiedImportRunning(false);
      setStopAfterCurrentAvailable(false);
      setPhase('ready');
      setStopAfterCurrentRequested(false);
      cancelAfterCurrentRef.current = false;
      setRenderTerminalState('active');
    }
  };

  const requestStopAfterCurrent = (): void => {
    if (!unifiedImportRunningRef.current) return;
    cancelAfterCurrentRef.current = true;
    setStopAfterCurrentRequested(true);
  };

  const closeSession = (): void => {
    if (phase === 'committing' || mediaWriteRef.current || unifiedImportRunningRef.current || graphicImportRunningRef.current ||
        renderTerminalState !== 'active') return;
    onClose();
  };

  const changeReviewRoute = (route: 'assets' | 'graphic' | 'sound' | 'video'): void => {
    if (phase === 'committing' || mediaWriteRef.current || unifiedImportRunningRef.current || graphicImportRunningRef.current ||
        renderTerminalState !== 'active') return;
    setReviewRoute(route);
  };

  const updateGraphicImporting = useCallback((importing: boolean): boolean => {
    if (importing) {
      if (recoveryRequiredRef.current || mediaWriteRef.current || unifiedImportRunningRef.current || graphicImportRunningRef.current) return false;
      graphicImportRunningRef.current = true;
    } else {
      graphicImportRunningRef.current = false;
    }
    setGraphicInstanceImporting(importing);
    return true;
  }, []);

  useEffect(() => {
    if (phase !== 'inspecting' && (!ir || !sessionId)) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closeSession();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeSession, ir, phase, sessionId]);

  if (phase === 'inspecting') {
    return (
      <FlaReviewPortal>
        <FlaStageAInspecting onCancel={closeSession} />
      </FlaReviewPortal>
    );
  }

  if (response && !response.ok) {
    return (
      <FlaReviewPortal>
        <FlaStageF3Blocked response={response} onClose={onClose} />
      </FlaReviewPortal>
    );
  }

  if (!ir || !sessionId) {
    const diagnostic = flaDiagnosticUserMessage(response);
    return (
      <FlaReviewPortal>
        <section
          aria-label="FLA 兼容性预览"
          aria-modal="true"
          className="fla-review-session"
          data-review-layout="portal"
          data-testid="fla-review-session"
          role="dialog"
        >
          <header className="fla-review-heading" data-testid="fla-review-header">
            <div>
              <p className="eyebrow">导入前检查</p>
              <h2>FLA 兼容性预览</h2>
            </div>
            <button autoFocus onClick={onClose} type="button">返回素材库</button>
          </header>
          <div className="fla-review-body fla-review-status-body">
            {diagnostic ? (
              <output data-testid="fla-review-diagnostic" role="alert">
                {diagnostic}
              </output>
            ) : (
              <output data-testid="fla-review-error" role="alert">
                FLA 检查失败，请关闭后重试。
              </output>
            )}
          </div>
        </section>
      </FlaReviewPortal>
    );
  }

  const closeLocked = phase === 'committing' || unifiedImportRunning || graphicInstanceImporting ||
    mediaWriteRef.current || unifiedImportRunningRef.current || graphicImportRunningRef.current || renderTerminalState !== 'active';
  const snapshotPreview = (
    <FlaStaticSnapshotReview
      active={reviewRoute === 'assets'}
      viewportCandidateIdentities={viewportCandidateIdentities}
      key={sessionId + ':' + ir.source.sha256 + ':snapshot'}
      checkedCandidateKeys={checkedCandidateKeys}
      importLocked={selectionLocked}
      onToggleCandidate={toggleUnifiedCandidate}
      onCheckCandidates={checkUnifiedCandidates}
      onClearCandidates={clearUnifiedCandidates}
      onReconcileCandidates={reconcileUnifiedCandidates}
      onRegisterImportRunner={registerSnapshotImportRunner}
      onWorkInProgressChange={setSnapshotWorkInProgress}
      onTerminalStateChange={setRenderTerminalState}
      onCandidatesChange={setSnapshotCandidates}
      onCatalogProgressChange={setCatalogProgress}
      focusedCandidateIdentityKey={focusedSnapshotCandidate?.identityKey ?? null}
      onDemandEntries={onDemandEntries}
      presentation="unified-preview"
      sessionId={sessionId}
      source={{ basename: ir.source.basename, sha256: ir.source.sha256 }}
      stage={ir.document}
      onImported={(result) => onSnapshotImported?.(result)}
    />
  );
  const sequencePreview = (
    <FlaFrameSequenceReview
      key={sessionId + ':' + ir.source.sha256 + ':sequence'}
      checkedCandidateKeys={checkedCandidateKeys}
      importLocked={selectionLocked}
      onToggleCandidate={toggleUnifiedCandidate}
      onReconcileCandidates={reconcileUnifiedCandidates}
      onRegisterImportRunner={registerSequenceImportRunner}
      onWorkInProgressChange={setSequenceWorkInProgress}
      onTerminalStateChange={setRenderTerminalState}
      onCandidatesChange={setSequenceCandidates}
      focusedCandidateIdentityKey={focusedSequenceCandidate?.identityKey ?? null}
      sourceSequenceStart={sourceSequenceStart}
      showUnifiedSequencePreview={showGeneratedSequencePreview}
      selectedOnlyView={selectedOnly}
      multiSelectMode={selectedCount > 0}
      canImportSingle={canImportFocusedSequence}
      onImportSingle={() => {
        if (focusedSequenceItem) void runImportAction([focusedSequenceItem]);
      }}
      presentation="unified-preview"
      sessionId={sessionId}
      sourceFps={ir.document.frameRate}
      source={{ basename: ir.source.basename, sha256: ir.source.sha256 }}
      embedded
      snapshot={snapshot}
      onImported={(result) => onSequenceImported?.(result)}
    />
  );

  return (
    <FlaReviewPortal>
      <section
        aria-label="FLA 导入工作台"
        aria-modal="true"
        className="fla-review-session fla-c03-session"
        data-review-layout="portal"
        data-testid="fla-review-session"
        data-workbench-route="unified"
        role="dialog"
      >
        <header className="fla-c03-header" data-testid="fla-review-header">
          <div>
            <h1 title={ir.source.basename}>{ir.source.basename}</h1>
          </div>
          <nav className="fla-c03-route-tabs" aria-label="FLA 导入类型" role="tablist">
            <button
              aria-controls="fla-review-assets-panel"
              aria-selected={reviewRoute === 'assets'}
              data-testid="fla-review-assets-tab"
              disabled={closeLocked}
              id="fla-review-assets-tab-control"
              onClick={() => changeReviewRoute('assets')}
              role="tab"
              type="button"
            >
              素材
            </button>
            <button
              aria-controls="fla-review-graphic-panel"
              aria-selected={reviewRoute === 'graphic'}
              data-testid="fla-review-graphic-tab"
              disabled={closeLocked}
              id="fla-review-graphic-tab-control"
              onClick={() => changeReviewRoute('graphic')}
              role="tab"
              type="button"
            >
              元件
            </button>
            {ir.sounds?.length ? (
              <button aria-controls="fla-review-sound-panel" aria-selected={reviewRoute === 'sound'}
                data-testid="fla-review-sound-tab" disabled={closeLocked} id="fla-review-sound-tab-control"
                onClick={() => changeReviewRoute('sound')} role="tab" type="button">
                声音
              </button>
            ) : null}
            {ir.videos?.length ? (
              <button aria-controls="fla-review-video-panel" aria-selected={reviewRoute === 'video'}
                data-testid="fla-review-video-tab" disabled={closeLocked} id="fla-review-video-tab-control"
                onClick={() => changeReviewRoute('video')} role="tab" type="button">
                视频
              </button>
            ) : null}
          </nav>
          <button
            aria-label="关闭"
            data-testid="fla-review-cancel"
            disabled={closeLocked}
            onClick={closeSession}
            title={closeLocked ? '正式导入完成前不能关闭。' : undefined}
            type="button"
          >
            <DecorativeIcon icon={X} />
          </button>
          {recoveryRequired ? <p className="fla-c03-recovery-notice" role="alert">
            请先核对工程及已保存结果。此 FLA 会话已停止正式导入。{recoveryMessage}
          </p> : null}
        </header>

        <div
          aria-labelledby="fla-review-assets-tab-control"
          className="fla-c03-review-route-panel"
          data-testid="fla-review-assets-panel"
          hidden={reviewRoute !== 'assets'}
          id="fla-review-assets-panel"
          role="tabpanel"
        >
        <FlaUnifiedWorkbench
          key={sessionId + ':' + ir.source.sha256}
          candidates={unifiedCandidates}
          allCandidates={unifiedCandidates}
          focusedCandidateIdentityKey={focusedCandidateIdentityKey}
          searchText={searchText}
          selectedOnly={selectedOnly}
          selectedCount={selectedCount}
          locked={selectionLocked}
          canImport={canImportSelected}
          importing={unifiedImportRunning}
          importKind={unifiedImportKind}
          stopAfterCurrentAvailable={stopAfterCurrentAvailable}
          stopAfterCurrentRequested={stopAfterCurrentRequested}
          progress={catalogProgress}
          receipt={importReceipt}
          singleModeSummary={singleModeSummary}
          singleImportLabel={focusedSingleCandidate ? '导入图片' : null}
          singleImportDisabled={!canImportFocused}
          showSnapshotPreview={showSnapshotPreview}
          showSequencePreview={showSequencePreview}
          snapshotPreview={snapshotPreview}
          sequencePreview={sequencePreview}
          previewAuxiliary={catalogProgress.phase === 'ready' && focusedCandidate &&
            (focusedCandidate.kind === 'snapshot' || focusedCandidate.kind === 'sequence') ? (() => {
              const target = focusedCandidate.operation.target;
              const sourceKey = JSON.stringify([sessionId, target.kind, target.sourceLibraryItemName, target.sourceTimelineIndex]);
              return <FlaSourceFrameSuggestions
                key={sourceKey}
                disabled={selectionLocked}
                sessionId={sessionId}
                target={target}
                initialOpen={sourceFrameDisclosure.current.get(sourceKey)}
                onOpenChange={(open) => sourceFrameDisclosure.current.set(sourceKey, open)}
                onChooseFrame={focusSourceFrame}
                onStartSequence={sourceSequence(target) ? startSourceSequence : undefined}
              />;
            })() : undefined}
          onViewportCandidates={setViewportCandidateIdentities}
          onSearchTextChange={(value) => {
            setSearchText(value);
          }}
          onToggleSelectedOnly={() => {

            setSelectedOnly((current) => !current);
          }}
          onFocusCandidate={focusUnifiedCandidate}
          onToggleCandidate={(candidate, checked) => {
            if (!selectionLocked && (!checked || candidate.selectable)) toggleUnifiedCandidate(describeFlaUnifiedCandidate(candidate), checked);
          }}
          onSelectCurrentResults={selectCurrentResults}
          onSelectRange={(items) => {
            if (!selectionLocked) checkUnifiedCandidates(items.map(describeFlaUnifiedCandidate));
          }}
          onClearSelection={clearAllUnifiedCandidates}
          onImport={() => void runImportAction()}
          onRetryItem={(key) => {
            if (selectionLocked || !importReceipt || importReceipt.requiresRecovery ||
                !importReceipt.items.some((item) => item.key === key && item.status === 'failed')) return;
            const candidate = unifiedCandidates.find((item) => item.selectable && flaUnifiedCandidateSelectionKey(item) === key);
            if (candidate) void runImportAction([describeFlaUnifiedCandidate(candidate)]);
          }}
          retryableKeys={new Set(unifiedCandidates.filter((item) => item.selectable).map(flaUnifiedCandidateSelectionKey))}
          onImportFocused={() => {
            if (focusedSingleItem) void runImportAction([focusedSingleItem]);
          }}
          onStopAfterCurrent={requestStopAfterCurrent}
        />
        </div>
        {ir.sounds?.length ? (
          <div aria-labelledby="fla-review-sound-tab-control" className="fla-c03-review-route-panel"
            id="fla-review-sound-panel" role="tabpanel" hidden={reviewRoute !== 'sound'}>
            <FlaSoundReview key={sessionId} sessionId={sessionId} enabled={reviewRoute === 'sound'} sounds={ir.sounds}
              timelines={ir.timelines}
              symbolTimelines={ir.symbolTimelines}
              snapshot={snapshot} importing={phase === 'committing'}
              createPreviewUrl={(bytes, mimeType) => URL.createObjectURL(new Blob([bytes], { type: mimeType }))}
              onImporting={updateMediaImporting}
              writeLocked={selectionLocked}
              onRecoveryRequired={requireRecovery}
              onImported={async (result) => { await onSoundImported?.(result); }}
              onSceneTimelineImported={(result) => { onSceneSoundTimelineImported?.(result); }} />
          </div>
        ) : null}
        {ir.videos?.length ? (
          <div aria-labelledby="fla-review-video-tab-control" className="fla-c03-review-route-panel"
            id="fla-review-video-panel" role="tabpanel" hidden={reviewRoute !== 'video'}>
            <FlaVideoReview
              key={sessionId}
              sessionId={sessionId}
              enabled={reviewRoute === 'video'}
              videos={ir.videos}
              snapshot={snapshot}
              importing={phase === 'committing'}
              onImporting={updateMediaImporting}
              writeLocked={selectionLocked}
              onRecoveryRequired={requireRecovery}
            />
          </div>
        ) : null}
        <div
          aria-labelledby="fla-review-graphic-tab-control"
          className="fla-c03-review-route-panel"
          data-testid="fla-review-graphic-panel"
          hidden={reviewRoute !== 'graphic'}
          id="fla-review-graphic-panel"
          role="tabpanel"
        >
          <FlaGraphicInstanceWorkbench
            enabled={reviewRoute === 'graphic' && !unifiedImportRunning}
            importLocked={selectionLocked}
            importDisabledReason={graphicImportDisabledReason}
            onRequestReimport={closeSession}
            onImportGraphicInstance={onImportGraphicInstance}
            onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
            onCharacterCreated={(result) => {
              onClose();
              onGraphicCharacterCreated?.(result);
            }}
            onImportingChange={updateGraphicImporting}
            onRecoveryRequired={requireRecovery}
            sessionId={sessionId}
            source={{ basename: ir.source.basename, sha256: ir.source.sha256 }}
            targetLookupPending={catalogProgress.phase === 'loading' || catalogProgress.phase === 'scanning'}
            targetRenderTargetId={mainSceneRenderTargetId}
          />
        </div>
      </section>
    </FlaReviewPortal>
  );
}

function flaDiagnosticUserMessage(response: FlaInspectionResponse | null): string | null {
  const diagnostics = response?.diagnostics;
  if (!diagnostics || diagnostics.length === 0) return null;
  const archive = diagnostics.find(
    (diagnostic) => diagnostic.category === 'archive-malformed',
  );
  return (archive ?? diagnostics[0]!).userMessage;
}


function FlaReviewPortal({ children }: { children: ReactNode }): React.JSX.Element {
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const appRoot = document.getElementById('root');
    if (!appRoot) return undefined;
    const wasInert = appRoot.inert;
    appRoot.inert = true;
    return () => {
      appRoot.inert = wasInert;
    };
  }, []);

  const surface = (
    <div
      aria-label="FLA 兼容性预览前景层"
      className="fla-review-portal"
      data-testid="fla-review-portal"
    >
      <div
        aria-hidden="true"
        className="fla-review-backdrop"
        data-testid="fla-review-backdrop"
      />
      {children}
    </div>
  );
  if (typeof document === 'undefined') return <>{children}</>;
  return createPortal(surface, document.body);
}
