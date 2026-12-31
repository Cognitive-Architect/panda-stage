import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  FlaStaticSnapshotCommitError,
  FlaRenderableTargetCatalogEntry,
  FlaStaticSnapshotCommitResponse,
  FlaSymbolChoices,
  FlaSymbolVisibility,
} from '../../shared/fla-static-snapshot-api';
import {
  finishFlaProfile,
  startFlaProfile,
} from '../../shared/fla-performance-profile';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { boundedUnsupportedReason, FlaStageF2UnavailableDetails } from './FlaStageF';
import { FlaOmittedCatalogDetails } from './FlaOmittedCatalogDetails';
import { FlaPreviewFailure } from './FlaPreviewFailure';
import type { FlaStageGTerminalState } from './FlaStageGTerminal';
import { flaStaticSnapshotClient, listFlaRenderableTargets, type FlaStaticSnapshotCatalogClient } from './fla-static-snapshot-render';
import {
  flaStaticSnapshotPreviewQueue,
  runFlaStaticSnapshotPreviewTransaction,
} from './fla-static-snapshot-preview-transaction';
import {
  FLA_SNAPSHOT_THUMBNAIL_CACHE_CAPACITY,
  flaStaticSnapshotCandidateKey,
  flaStaticSnapshotCandidateKindLabel,
  flaStaticSnapshotCandidateLabel,
  flaStaticSnapshotCandidateRole,
  groupFlaStaticSnapshotCandidates,
  type FlaStaticSnapshotCandidateFilter,
  type FlaStaticSnapshotCandidatePreview,
  type FlaStaticSnapshotCandidatePreviews,
} from './fla-static-snapshot-candidates';
import {
  createFlaWorkbenchCandidateSelection,
  createFlaWorkbenchCandidates,
  flaWorkbenchSnapshotIdentityKey,
  focusFlaWorkbenchCandidate,
  readableFlaCandidateLabel,
  reconcileFlaWorkbenchFocus,
  type FlaWorkbenchCandidate,
} from './fla-workbench-candidates';
import {
  describeFlaUnifiedCandidate,
  flaUnifiedCandidateSelectionKey,
  type FlaUnifiedImportItem,
  type FlaUnifiedImportRunner,
  type FlaUnifiedRouteResult,
} from './fla-unified-import';

interface FlaStaticSnapshotStageFacts {
  width: number;
  height: number;
  frameRate: number;
}

interface FlaStaticSnapshotReviewProps {
  active?: boolean;
  deferPreviewScan?: boolean;
  viewportCandidateIdentities?: readonly string[];
  sessionId: string;
  source: { basename: string; sha256: string };
  stage?: FlaStaticSnapshotStageFacts;
  checkedCandidateKeys: ReadonlySet<string>;
  importLocked: boolean;
  onToggleCandidate: (item: FlaUnifiedImportItem, checked: boolean) => void;
  onCheckCandidates: (items: readonly FlaUnifiedImportItem[]) => void;
  onClearCandidates: (keys: readonly string[]) => void;
  onReconcileCandidates: (kind: 'snapshot', keys: ReadonlySet<string>) => void;
  onRegisterImportRunner: (runner: FlaUnifiedImportRunner | null) => void;
  onImported: (response: FlaStaticSnapshotCommitResponse) => void;
  onWorkInProgressChange?: (busy: boolean) => void;
  onTerminalStateChange?: (state: FlaStageGTerminalState) => void;
  presentation?: 'standard' | 'unified-preview';
  focusedCandidateIdentityKey?: string | null;
  onDemandEntries?: readonly FlaRenderableTargetCatalogEntry[];
  onCandidatesChange?: (candidates: readonly FlaWorkbenchCandidate[]) => void;
  onCatalogProgressChange?: (progress: {
    phase: 'loading' | 'scanning' | 'ready' | 'error';
    completed: number;
    total: number;
    omittedCandidateCount: number;
  }) => void;
}

const EMPTY_ON_DEMAND_ENTRIES: readonly FlaRenderableTargetCatalogEntry[] = [];

type SnapshotPhase = 'loading' | 'scanning' | 'ready' | 'error';
type ImportItemStatus = 'imported' | 'duplicate' | 'failed' | 'not-attempted';

export interface SnapshotImportItem {
  key: string;
  label: string;
  status: ImportItemStatus;
  baseRevision?: number;
  savedRevision?: number;
  assetId?: string;
  assetFileName?: string;
  message?: string;
}

export interface SnapshotImportReceipt {
  selectedCount: number;
  items: SnapshotImportItem[];
  requiresRecovery?: boolean;
  partial: boolean;
  warnings: string[];
  finalProject: EditorProjectSnapshot['project'];
  finalRevision: number;
  cancelled: boolean;
  recovery?: Pick<FlaStaticSnapshotCommitError, 'code' | 'message' | 'residualPaths'>;
}

type FocusedSnapshotPreview =
  | { key: string; status: 'loading' }
  | { key: string; status: 'ready'; url: string; png: Blob; sha256: string; width: number; height: number; maskWarning?: string; ikPoseWarning?: string; projectionWarning?: string; symbolChoices?: FlaSymbolChoices }
  | { key: string; status: 'error'; message: string };

function SymbolVisibilitySelect({ choices, visibility, disabled, onChange }: {
  choices: FlaSymbolChoices;
  visibility?: FlaSymbolVisibility;
  disabled: boolean;
  onChange: (visibility: FlaSymbolVisibility) => void;
}): React.JSX.Element {
  const page = visibility?.page ?? 0;
  const items = choices.selectedOnOtherPage ? [choices.selectedOnOtherPage, ...choices.items] : choices.items;
  const labels = new Map<string, string>();
  for (const { name } of items) {
    const label = readableFlaCandidateLabel(name);
    if (!labels.has(label)) labels.set(label, name);
    else if (labels.get(label) !== name) labels.set(label, '');
  }
  return (
    <label className="fla-snapshot-symbol-picker">
      隐藏元件
      <select aria-label="隐藏元件" disabled={disabled} value={visibility?.hiddenId ?? ''}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === 'next' || value === 'previous') onChange({ ...visibility, page: page + (value === 'next' ? 1 : -1) });
          else onChange({ page, hiddenId: value || undefined });
        }}>
        <option value="">显示全部</option>
        {page > 0 ? <option value="previous">上一页元件</option> : null}
        {items.map(({ id, name, occurrence }) => {
          const shortName = readableFlaCandidateLabel(name);
          return <option key={id} value={id} title={name}>
            {labels.get(shortName) ? shortName : name}{occurrence > 1 ? `（第 ${occurrence} 个）` : ''}
          </option>;
        })}
        {choices.truncated ? <option value="next">下一页元件</option> : null}
      </select>
    </label>
  );
}

export function FlaStaticSnapshotReview({
  active = true,
  deferPreviewScan = false,
  viewportCandidateIdentities,
  sessionId,
  source,
  stage,
  checkedCandidateKeys,
  importLocked,
  onToggleCandidate,
  onCheckCandidates,
  onClearCandidates,
  onReconcileCandidates,
  onRegisterImportRunner,
  onImported,
  onWorkInProgressChange,
  onTerminalStateChange,
  presentation = 'standard',
  focusedCandidateIdentityKey,
  onDemandEntries = EMPTY_ON_DEMAND_ENTRIES,
  onCandidatesChange,
  onCatalogProgressChange,
}: FlaStaticSnapshotReviewProps): React.JSX.Element {
  const [phase, setPhase] = useState<SnapshotPhase>('loading');
  const [catalogEntries, setEntries] = useState<FlaRenderableTargetCatalogEntry[]>([]);
  const entries = useMemo(() => {
    const byKey = new Map(catalogEntries.map(entry => [flaStaticSnapshotCandidateKey(entry), entry]));
    for (const entry of onDemandEntries) byKey.set(flaStaticSnapshotCandidateKey(entry), entry);
    return [...byKey.values()];
  }, [catalogEntries, onDemandEntries]);
  const [catalogSummary, setCatalogSummary] = useState('');
  const [omittedCandidateCount, setOmittedCandidateCount] = useState(0);
  const [previews, setPreviews] = useState<FlaStaticSnapshotCandidatePreviews>({});
  const [candidateSelection, setCandidateSelection] = useState(createFlaWorkbenchCandidateSelection);
  const [focusedPreview, setFocusedPreview] = useState<FocusedSnapshotPreview | null>(null);
  const [candidateSearch, setCandidateSearch] = useState('');
  const [candidateFilter, setCandidateFilter] = useState<FlaStaticSnapshotCandidateFilter>('all');
  const [scanProgress, setScanProgress] = useState(0);
  const [errorMessage, setErrorMessage] = useState('');
  const [previewRetry, setPreviewRetry] = useState(0);
  const retryIdentityRef = useRef<string | null>(null);
  const editedSelections = useRef(new Map<string, string>());
  const activeRef = useRef(active);
  activeRef.current = active;
  const previewUrlsRef = useRef(new Set<string>());
  const onDemandUrlsRef = useRef(new Map<string, string>());
  const focusedPreviewUrlRef = useRef<{ key: string; url: string } | null>(null);
  const focusedCandidateIdentityKeyRef = useRef<string | null>(null);
  const activePreviewRequestIdRef = useRef<string | null>(null);
  const pendingScanProgressProfileRef = useRef<{
    progress: number;
    startedAt: number | null;
    candidateIndex: number;
    targetId: string;
    status: string;
  } | null>(null);
  const thumbnailImageLoadStartedAtRef = useRef(new Map<string, {
    startedAt: number | null;
    candidateIndex: number;
    targetId: string;
  }>());
  const candidateContext = useMemo(
    () => ({ sessionId, source: { basename: source.basename, sha256: source.sha256 } }),
    [sessionId, source.basename, source.sha256],
  );
  useLayoutEffect(() => {
    const pending = pendingScanProgressProfileRef.current;
    if (!pending || pending.progress !== scanProgress) return;
    finishFlaProfile('ui.scan.react-state-commit', pending.startedAt, {
      candidateIndex: pending.candidateIndex,
      targetId: pending.targetId,
      status: pending.status,
    });
    pendingScanProgressProfileRef.current = null;
  }, [scanProgress]);

  useEffect(() => {
    const kept = new Set(entries.map(flaStaticSnapshotCandidateKey));
    const evicted = [...onDemandUrlsRef.current].filter(([key]) => !kept.has(key));
    for (const [key, url] of evicted) {
      URL.revokeObjectURL(url);
      previewUrlsRef.current.delete(url);
      onDemandUrlsRef.current.delete(key);
    }
    if (evicted.length) {
      setPreviews(current => {
        const next = { ...current };
        for (const [key] of evicted) delete next[key];
        return next;
      });
    }
  }, [entries]);

  const entryByKey = useMemo(
    () => new Map(entries.map((entry) => [flaStaticSnapshotCandidateKey(entry), entry])),
    [entries],
  );
  const candidates = useMemo(
    () => createFlaWorkbenchCandidates({
      context: candidateContext,
      snapshotEntries: entries,
      snapshotPreviews: previews,
      selection: createFlaWorkbenchCandidateSelection(candidateSelection.focusedCandidateId),
    })
      .filter((candidate) => candidate.kind === 'snapshot')
      .map((candidate) => ({
        ...candidate,
        checked: checkedCandidateKeys.has(flaUnifiedCandidateSelectionKey(candidate)),
      })),
    [candidateContext, candidateSelection.focusedCandidateId, checkedCandidateKeys, entries, previews],
  );
  useEffect(() => {
    onCandidatesChange?.(candidates);
  }, [candidates, onCandidatesChange]);

  // Rebind only explicit, successful edits. Unsolicited pixel changes still fail the ordinary SHA check.
  useLayoutEffect(() => {
    if (importLocked || !editedSelections.current.size) return;
    const refreshed: FlaUnifiedImportItem[] = [];
    for (const candidate of candidates) {
      const previous = editedSelections.current.get(candidate.identityKey);
      if (!previous) continue;
      if (checkedCandidateKeys.has(previous)) {
        if (!candidate.preview.verified) continue;
        refreshed.push(describeFlaUnifiedCandidate(candidate));
      }
      editedSelections.current.delete(candidate.identityKey);
    }
    if (refreshed.length) onCheckCandidates(refreshed);
  }, [candidates, checkedCandidateKeys, importLocked, onCheckCandidates]);

  useEffect(() => {
    onCatalogProgressChange?.({
      phase,
      completed: scanProgress,
      total: catalogEntries.length,
      omittedCandidateCount,
    });
  }, [catalogEntries.length, omittedCandidateCount, onCatalogProgressChange, phase, scanProgress]);

  useEffect(() => {
    if (!focusedCandidateIdentityKey) return;
    const candidate = candidates.find((item) => item.identityKey === focusedCandidateIdentityKey);
    if (!candidate) return;
    setCandidateSelection((current) => focusFlaWorkbenchCandidate(current, candidate.id));
  }, [candidates, focusedCandidateIdentityKey]);
  const candidateById = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.id, candidate])),
    [candidates],
  );
  const selectedCandidateKeys = useMemo(
    () => new Set(candidates.filter((candidate) => candidate.checked).map((candidate) => candidate.id)),
    [candidates],
  );
  const visibleGroups = useMemo(
    () => groupFlaStaticSnapshotCandidates(entries, previews, candidateSearch, candidateFilter),
    [candidateFilter, candidateSearch, entries, previews],
  );
  const visibleCandidates = useMemo(
    () => visibleGroups.flatMap((group) => group.entries)
      .map((entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry)))
      .filter((candidate) => candidate !== undefined),
    [candidateById, visibleGroups],
  );
  const effectiveFocusedCandidateKey = useMemo(
    () => reconcileFlaWorkbenchFocus(
      visibleCandidates,
      candidateSelection.focusedCandidateId,
      phase === 'scanning',
    ),
    [candidateSelection.focusedCandidateId, phase, visibleCandidates],
  );
  const effectiveFocusedCandidateIdentityKey = effectiveFocusedCandidateKey
    ? candidateById.get(effectiveFocusedCandidateKey)?.identityKey ?? null
    : null;
  focusedCandidateIdentityKeyRef.current = effectiveFocusedCandidateIdentityKey;
  const focusedEntry = effectiveFocusedCandidateKey
    ? entryByKey.get(effectiveFocusedCandidateKey) ?? null
    : null;
  const focusedStatus = focusedEntry
    ? previews[flaStaticSnapshotCandidateKey(focusedEntry)]
    : undefined;
  const focusedPreviewForEntry = effectiveFocusedCandidateIdentityKey &&
    focusedPreview?.key === effectiveFocusedCandidateIdentityKey
    ? focusedPreview
    : null;
  const previewAreaState = !effectiveFocusedCandidateKey ? 'empty' : focusedPreviewForEntry?.status ?? (
    focusedStatus?.status === 'supported'
      ? 'loading'
      : focusedStatus?.status ?? 'needs-preview'
  );
  const visibleSupportedCount = visibleGroups.reduce(
    (count, group) => count + group.entries.filter(
      (entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry))?.selectable,
    ).length,
    0,
  );
  const selectedEntries = useMemo(
    () => entries.filter((entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry))?.checked),
    [candidateById, entries],
  );
  const countStatus = (status: string) => candidates.filter(candidate => candidate.preview.status === status).length;
  const blankCount = countStatus('blank');
  const unsupportedCount = countStatus('unsupported');
  const failedCount = countStatus('error');
  const uncheckedCount = countStatus('unscanned');
  const verifiedCount = countStatus('verified');

  const currentSelectableKeys = useMemo(
    () => new Set(candidates.flatMap(candidate => {
      const pending = editedSelections.current.get(candidate.identityKey);
      if (pending && !candidate.preview.verified) return [pending];
      return candidate.selectable || candidate.discovered ? [flaUnifiedCandidateSelectionKey(candidate)] : [];
    })),
    [candidates],
  );

  useEffect(() => {
    onReconcileCandidates('snapshot', currentSelectableKeys);
  }, [currentSelectableKeys, onReconcileCandidates]);

  useEffect(() => {
    setCandidateSelection(createFlaWorkbenchCandidateSelection());
  }, [sessionId, source.sha256]);
  const checkedCatalogSummary = entries.length === 0
    ? catalogSummary
    : phase === 'scanning'
      ? `正在检查候选预览 ${scanProgress} / ${entries.length}；目前 ${verifiedCount} 项可导入、${unsupportedCount} 项不支持、${blankCount} 项为空白、${failedCount} 项加载失败、${uncheckedCount} 项尚未检查。`
      : `当前结果：${verifiedCount} 项可导入、${unsupportedCount} 项不支持、${blankCount} 项为空白、${failedCount} 项加载失败、${uncheckedCount} 项尚未检查。`;

  useEffect(() => {
    onWorkInProgressChange?.(phase === 'loading' || phase === 'scanning');
  }, [onWorkInProgressChange, phase]);

  useEffect(() => () => onWorkInProgressChange?.(false), [onWorkInProgressChange]);

  const updateFocusedPreview = useCallback((next: FocusedSnapshotPreview | null): void => {
    const nextUrl = next?.status === 'ready' ? next.url : null;
    const currentUrl = focusedPreviewUrlRef.current;
    if (currentUrl && currentUrl.url !== nextUrl) URL.revokeObjectURL(currentUrl.url);
    focusedPreviewUrlRef.current = nextUrl && next
      ? { key: next.key, url: nextUrl }
      : null;
    setFocusedPreview(next);
  }, []);

  const rememberThumbnail = useCallback((id: string, thumbnail: string, sha256: string): void => {
    const replaced = onDemandUrlsRef.current.get(id);
    if (replaced) {
      onDemandUrlsRef.current.delete(id);
      URL.revokeObjectURL(replaced);
      previewUrlsRef.current.delete(replaced);
    }
    onDemandUrlsRef.current.set(id, thumbnail);
    previewUrlsRef.current.add(thumbnail);
    const evicted = onDemandUrlsRef.current.size > FLA_SNAPSHOT_THUMBNAIL_CACHE_CAPACITY
      ? onDemandUrlsRef.current.entries().next().value
      : undefined;
    if (evicted) {
      const [evictedId, url] = evicted;
      onDemandUrlsRef.current.delete(evictedId);
      previewUrlsRef.current.delete(url);
      URL.revokeObjectURL(url);
    }
    setPreviews((current) => {
      const next = { ...current };
      if (evicted) {
        const previous = current[evicted[0]];
        if (previous?.status === 'supported') next[evicted[0]] = { ...previous, previewUrl: undefined };
      }
      next[id] = { status: 'supported', previewUrl: thumbnail, sha256, symbolVisibility: current[id]?.symbolVisibility };
      return next;
    });
  }, []);

  function changeHiddenSymbol(symbolVisibility: FlaSymbolVisibility): void {
    const key = effectiveFocusedCandidateKey;
    if (!key || importLocked || phase !== 'ready') return;
    const candidate = candidateById.get(key);
    if (candidate?.checked) editedSelections.current.set(candidate.identityKey, flaUnifiedCandidateSelectionKey(candidate));
    updateFocusedPreview(null);
    setPreviews(current => ({
      ...current,
      [key]: { status: 'checking', symbolVisibility },
    }));
  }

  const markFocusedPreviewUnavailable = useCallback((candidateId: string, identityKey: string, message: string, status: 'error' | 'unsupported' | 'blank' = 'error'): void => {
    updateFocusedPreview({ key: identityKey, status: 'error', message });
    setPreviews((current) => ({
      ...current,
      [candidateId]: { ...current[candidateId], status, reason: message },
    }));
  }, [updateFocusedPreview]);

  useEffect(() => {
    onTerminalStateChange?.('active');
    editedSelections.current.clear();
    let disposed = false;
    let scanRequestId: string | null = null;

    const setCandidatePreview = (key: string, preview: FlaStaticSnapshotCandidatePreview): void => {
      setPreviews((current) => ({ ...current, [key]: preview }));
    };
    const setCandidatePreviewAndProgress = (
      index: number,
      entry: FlaRenderableTargetCatalogEntry,
      preview: FlaStaticSnapshotCandidatePreview,
    ): void => {
      const key = flaStaticSnapshotCandidateKey(entry);
      const startedAt = startFlaProfile();
      setCandidatePreview(key, preview);
      pendingScanProgressProfileRef.current = {
        progress: index + 1,
        startedAt,
        candidateIndex: index,
        targetId: entry.target.renderTargetId,
        status: preview.status,
      };
      setScanProgress(index + 1);
    };

    void (async () => {
      try {
        const catalogStartedAt = startFlaProfile();
        const response = presentation === 'unified-preview'
          ? await listFlaRenderableTargets(sessionId, true, () => !disposed)
          : await flaStaticSnapshotClient.catalog(sessionId, { includeAuthoredStates: true });
        if (!response) return;
        finishFlaProfile('ui.catalog.main-roundtrip', catalogStartedAt, {
          outcome: response.ok ? 'success' : response.error.code,
          candidateCount: response.ok ? response.entries.length : 0,
        });
        if (disposed) return;
        if (!response.ok) {
          setErrorMessage(response.error.message);
          setPhase('error');
          return;
        }

        setEntries(response.entries);
        setCatalogSummary(response.summary);
        setOmittedCandidateCount(response.omittedCandidateCount);
        if (deferPreviewScan || response.directory) {
          setPreviews(Object.fromEntries(response.entries
            .filter((entry) => entry.previewSupported && !entry.isBlank)
            .map((entry) => [flaStaticSnapshotCandidateKey(entry), { status: 'unscanned' }])));
          setPhase('ready');
          return;
        }
        const firstReviewable =
          response.entries.find((entry) =>
            flaStaticSnapshotCandidateRole(entry) === 'scene-referenced-graphic' &&
            entry.previewSupported && !entry.isBlank,
          ) ??
          response.entries.find((entry) =>
            flaStaticSnapshotCandidateRole(entry) === 'scene' &&
            entry.previewSupported && !entry.isBlank,
          ) ??
          response.entries.find((entry) => entry.previewSupported && !entry.isBlank);
        const firstEntry = firstReviewable ?? response.entries[0];
        setCandidateSelection((current) => focusFlaWorkbenchCandidate(
          current,
          firstEntry ? flaStaticSnapshotCandidateKey(firstEntry) : null,
        ));
        setPhase('scanning');

        for (let index = 0; index < response.entries.length; index += 1) {
          if (disposed) return;
          const entry = response.entries[index];
          if (!entry) continue;
          const candidateStartedAt = startFlaProfile();
          if (entry.isBlank) {
            setCandidatePreviewAndProgress(index, entry, { status: 'blank' });
            finishFlaProfile('ui.scan.candidate-total', candidateStartedAt, {
              candidateIndex: index,
              targetId: entry.target.renderTargetId,
              outcome: 'blank',
            });
            continue;
          }
          if (!entry.previewSupported) {
            setCandidatePreviewAndProgress(index, entry, {
              status: 'unsupported',
              reason: entry.unsupportedReason ?? '当前无法安全生成预览。',
            });
            finishFlaProfile('ui.scan.candidate-total', candidateStartedAt, {
              candidateIndex: index,
              targetId: entry.target.renderTargetId,
              outcome: 'catalog-unsupported',
            });
            continue;
          }

          let requestId: string = crypto.randomUUID();
          scanRequestId = requestId;
          const outcome = await runFlaStaticSnapshotPreviewTransaction(
            flaStaticSnapshotClient,
            {
              format: 'fla-static-snapshot-preview',
              version: 1,
              requestId,
              sessionId,
              target: {
                ...entry.target,
                selectedFrameIndex: entry.target.selectedFrameIndex ?? 0,
              },
            },
            flaStaticSnapshotPreviewQueue,
            undefined,
            {
              shouldRun: () => !disposed && activeRef.current,
              retryCancelled: () => activeRef.current && focusedCandidateIdentityKeyRef.current === flaWorkbenchSnapshotIdentityKey(candidateContext, entry),
              profileLabel: 'candidate-scan',
              candidateIndex: index,
              onRequestStart: (activeRequestId) => {
                requestId = activeRequestId;
                activePreviewRequestIdRef.current = requestId;
              },
              onRequestSettled: (requestId) => {
                if (activePreviewRequestIdRef.current === requestId) {
                  activePreviewRequestIdRef.current = null;
                }
                if (scanRequestId === requestId) scanRequestId = null;
              },
            },
          );
          if (disposed) return;
          if (outcome.skipped || (!outcome.response?.ok && outcome.response?.error.code === 'RENDER_CANCELLED' &&
              (!activeRef.current || focusedCandidateIdentityKeyRef.current !== flaWorkbenchSnapshotIdentityKey(candidateContext, entry)))) {
            setCandidatePreviewAndProgress(index, entry, { status: 'checking' });
            continue;
          }
          if (outcome.cleanupError) {
            const previewFailure = outcome.operationError?.message;
            throw new Error(
              `预览资源清理失败，检查已停止。${previewFailure ? `${previewFailure}；` : ''}${outcome.cleanupError.message}`,
            );
          }
          if (outcome.operationError) {
            setCandidatePreviewAndProgress(index, entry, {
              status: 'error',
              reason: outcome.operationError.message,
            });
          } else if (!outcome.response?.ok || !outcome.response.bytes) {
            setCandidatePreviewAndProgress(index, entry, {
              status: 'error',
              reason: outcome.response?.ok ? '预览没有返回图像。' : outcome.response?.error.message ?? '预览失败。',
            });
          } else {
            try {
              const thumbnailStartedAt = startFlaProfile();
              const png = createSnapshotPng(outcome.response.bytes);
              const previewUrl = await createCandidateThumbnailUrl(png);
              finishFlaProfile('ui.thumbnail.candidate-create', thumbnailStartedAt, {
                candidateIndex: index,
                targetId: entry.target.renderTargetId,
                pngByteLength: outcome.response.bytes.byteLength,
              });
              if (disposed) {
                URL.revokeObjectURL(previewUrl);
                return;
              }
              previewUrlsRef.current.add(previewUrl);
              thumbnailImageLoadStartedAtRef.current.set(previewUrl, {
                startedAt: startFlaProfile(),
                candidateIndex: index,
                targetId: entry.target.renderTargetId,
              });
              const identityKey = flaWorkbenchSnapshotIdentityKey(candidateContext, entry);
              if (focusedCandidateIdentityKeyRef.current === identityKey) {
                const fullSizeUrl = URL.createObjectURL(png);
                updateFocusedPreview({
                  key: identityKey,
                  status: 'ready',
                  url: fullSizeUrl,
                  png,
                  sha256: outcome.response.sha256,
                  width: outcome.response.width,
                  height: outcome.response.height,
                  maskWarning: outcome.response.maskWarning,
                  ikPoseWarning: outcome.response.ikPoseWarning,
                  projectionWarning: outcome.response.projectionWarning,
                });
              }
              setCandidatePreviewAndProgress(index, entry, {
                status: 'supported',
                previewUrl,
                sha256: outcome.response.sha256,
              });
            } catch (error) {
              setCandidatePreviewAndProgress(index, entry, {
                status: 'error',
                reason: error instanceof Error ? error.message : '无法显示预览图像。',
              });
            }
          }
          finishFlaProfile('ui.scan.candidate-total', candidateStartedAt, {
            candidateIndex: index,
            targetId: entry.target.renderTargetId,
            outcome: outcome.operationError
              ? 'preview-error'
              : outcome.response?.ok
                ? 'preview-supported'
                : 'preview-unsupported',
          });
        }
        if (!disposed) setPhase('ready');
      } catch (error) {
        if (disposed) return;
        setErrorMessage(error instanceof Error ? error.message : '无法检查 FLA 候选。');
        setPhase('error');
      }
    })();

    return () => {
      disposed = true;
      onTerminalStateChange?.('active');
      const requestId = activePreviewRequestIdRef.current ?? scanRequestId;
      if (requestId) {
        void flaStaticSnapshotClient.cancel({
          format: 'fla-static-snapshot-cancel',
          version: 1,
          requestId,
        }).catch(() => undefined);
      }
      void flaStaticSnapshotClient.cancel({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        sessionId,
      }).catch(() => undefined);
      for (const previewUrl of previewUrlsRef.current) URL.revokeObjectURL(previewUrl);
      previewUrlsRef.current.clear();
      onDemandUrlsRef.current.clear();
      thumbnailImageLoadStartedAtRef.current.clear();
      const fullSizePreview = focusedPreviewUrlRef.current;
      if (fullSizePreview) URL.revokeObjectURL(fullSizePreview.url);
      focusedPreviewUrlRef.current = null;
    };
  }, [candidateContext, deferPreviewScan, onTerminalStateChange, presentation, sessionId, updateFocusedPreview]);

  useEffect(() => {
    // The legacy catalog scan owns preview requests until it settles. In the
    // deferred workbench the catalog is already ready before any raster work.
    if (!active || phase === 'scanning') return;
    const candidateId = effectiveFocusedCandidateKey;
    const identityKey = effectiveFocusedCandidateIdentityKey;
    const entry = focusedEntry;
    const status = focusedStatus;
    const isOnDemand = Boolean(entry && onDemandEntries.includes(entry));
    const unchecked = entry?.unchecked === true;
    if (deferPreviewScan && !isOnDemand && !unchecked) return;
    const explicitRetry = Boolean(identityKey && retryIdentityRef.current === identityKey);
    const needsFreshPreview = explicitRetry || (phase === 'ready' &&
      (status?.status === 'checking' || ((isOnDemand || unchecked) && (!status || status.status === 'unscanned'))));
    const canRequest = Boolean(
      candidateId && identityKey && entry && ((status?.status === 'supported' && status.sha256) || needsFreshPreview) &&
      phase === 'ready',
    );

    if (!canRequest || !candidateId || !identityKey || !entry) {
      if (
        phase !== 'ready' ||
        focusedPreviewUrlRef.current && focusedPreviewUrlRef.current.key !== identityKey
      ) {
        updateFocusedPreview(null);
      }
      return;
    }
    if (!explicitRetry && focusedPreviewUrlRef.current?.key === identityKey) return;
    if (explicitRetry) retryIdentityRef.current = null;

    let disposed = false;
    let requestId: string = crypto.randomUUID();
    updateFocusedPreview({ key: identityKey, status: 'loading' });

    void (async () => {
      const outcome = await runFlaStaticSnapshotPreviewTransaction(
        flaStaticSnapshotClient,
        {
          format: 'fla-static-snapshot-preview',
          version: 1,
          requestId,
          sessionId,
          symbolVisibility: status?.symbolVisibility ?? {},
          target: {
            ...entry.target,
            selectedFrameIndex: entry.target.selectedFrameIndex ?? 0,
          },
        },
        flaStaticSnapshotPreviewQueue,
        undefined,
        {
          shouldRun: () => !disposed && focusedCandidateIdentityKeyRef.current === identityKey,
          retryCancelled: true,
          profileLabel: 'focused-preview',
          onRequestStart: (activeRequestId) => {
            requestId = activeRequestId;
            activePreviewRequestIdRef.current = requestId;
          },
          onRequestSettled: (requestId) => {
            if (activePreviewRequestIdRef.current === requestId) {
              activePreviewRequestIdRef.current = null;
            }
          },
        },
      );
      if (disposed || outcome.skipped || focusedCandidateIdentityKeyRef.current !== identityKey) return;

      const failureMessage = outcome.cleanupError
        ? outcome.cleanupError.message
        : outcome.operationError
          ? outcome.operationError.message
          : !outcome.response?.ok || !outcome.response.bytes
            ? outcome.response?.ok ? '预览没有返回图像。' : outcome.response?.error.message ?? '预览失败。'
            : !needsFreshPreview && outcome.response.sha256 !== status?.sha256
              ? '候选图像已变化。请重新检查后再导入。'
              : null;
      if (failureMessage) {
        const error = outcome.response && !outcome.response.ok ? outcome.response.error : null;
        const status = error?.code === 'TARGET_EMPTY' ? 'blank' : error?.code === 'TARGET_UNSUPPORTED' ? 'unsupported' : 'error';
        markFocusedPreviewUnavailable(candidateId, identityKey, failureMessage, status);
        return;
      }

      const response = outcome.response;
      if (!response?.ok) return;
      const png = createSnapshotPng(response.bytes);
      if (needsFreshPreview || !onDemandUrlsRef.current.has(candidateId) && entry.unchecked) {
        const thumbnail = await createCandidateThumbnailUrl(png);
        if (disposed || focusedCandidateIdentityKeyRef.current !== identityKey) {
          URL.revokeObjectURL(thumbnail);
          return;
        }
        rememberThumbnail(candidateId, thumbnail, response.sha256);
      }
      const url = URL.createObjectURL(png);
      if (disposed || focusedCandidateIdentityKeyRef.current !== identityKey) {
        URL.revokeObjectURL(url);
        return;
      }
      updateFocusedPreview({
        key: identityKey,
        status: 'ready',
        url,
        png,
        sha256: response.sha256,
        width: response.width,
        height: response.height,
        maskWarning: response.maskWarning,
        ikPoseWarning: response.ikPoseWarning,
        projectionWarning: response.projectionWarning,
        symbolChoices: response.symbolChoices,
      });
    })().catch((error: unknown) => {
      if (disposed || focusedCandidateIdentityKeyRef.current !== identityKey) return;
      markFocusedPreviewUnavailable(
        candidateId,
        identityKey,
        error instanceof Error ? error.message : String(error),
      );
    });

    return () => {
      disposed = true;
      if (activePreviewRequestIdRef.current === requestId) {
        void flaStaticSnapshotClient.cancel({
          format: 'fla-static-snapshot-cancel',
          version: 1,
          requestId,
        }).catch(() => undefined);
      }
    };
  }, [active, deferPreviewScan, effectiveFocusedCandidateIdentityKey, effectiveFocusedCandidateKey, focusedEntry, focusedStatus?.sha256, focusedStatus?.status, focusedStatus?.symbolVisibility, markFocusedPreviewUnavailable, onDemandEntries, phase, previewRetry, rememberThumbnail, sessionId, updateFocusedPreview]);

  // Keep the active viewport below the cache limit so scrolling can restore
  // images without evicting each other in a perpetual retry loop.
  const nearby = useMemo(() => new Set(viewportCandidateIdentities?.slice(0, 80)), [viewportCandidateIdentities]);
  const failedThumbnailLoads = useRef(new Set<string>());
  useEffect(() => {
    for (const id of failedThumbnailLoads.current) {
      const candidate = candidates.find((value) => value.id === id);
      if (!candidate || !nearby.has(candidate.identityKey)) failedThumbnailLoads.current.delete(id);
    }
  }, [candidates, nearby]);
  const reusableFocusedPng = focusedStatus?.status === 'supported' &&
      focusedPreviewForEntry?.status === 'ready' && focusedStatus.sha256 === focusedPreviewForEntry.sha256
    ? focusedPreviewForEntry.png : undefined;
  const upcoming = active && !importLocked && phase === 'ready' &&
      (!focusedEntry?.unchecked || focusedPreviewForEntry?.status === 'ready' ||
       focusedStatus?.status === 'blank' || focusedStatus?.status === 'unsupported' || focusedStatus?.status === 'error')
    ? candidates.find((candidate) => candidate.kind === 'snapshot' && candidate.discovered &&
      (candidate.unscanned || (candidate.preview.status === 'verified' && !candidate.preview.previewUrl &&
        !failedThumbnailLoads.current.has(candidate.id))) &&
      (candidate.id !== effectiveFocusedCandidateKey || Boolean(reusableFocusedPng)) && nearby.has(candidate.identityKey))
    : undefined;
  const upcomingEntry = upcoming ? entryByKey.get(upcoming.id) : undefined;
  const upcomingKey = upcoming?.id;
  const upcomingVisibility = upcomingKey ? previews[upcomingKey]?.symbolVisibility : undefined;
  const checkedThumbnailSha = upcoming?.preview.status === 'verified' ? upcoming.preview.sha256 : undefined;
  const localThumbnailSource = upcomingKey === effectiveFocusedCandidateKey ? reusableFocusedPng : undefined;
  useEffect(() => {
    if (!upcomingKey || !upcomingEntry) return;
    let disposed = false;
    let started = false;
    if (localThumbnailSource && checkedThumbnailSha) {
      void createCandidateThumbnailUrl(localThumbnailSource).then((url) => {
        if (disposed) URL.revokeObjectURL(url);
        else rememberThumbnail(upcomingKey, url, checkedThumbnailSha);
      }).catch(() => {
        if (disposed) return;
        failedThumbnailLoads.current.add(upcomingKey);
        setPreviews(current => ({ ...current }));
      });
      return () => { disposed = true; };
    }
    const requestId = crypto.randomUUID();
    void runFlaStaticSnapshotPreviewTransaction(flaStaticSnapshotClient, {
      format: 'fla-static-snapshot-preview', version: 1, sessionId, requestId,
      target: upcomingEntry.target,
      symbolVisibility: upcomingVisibility,
    }, flaStaticSnapshotPreviewQueue, undefined, {
      shouldRun: () => !disposed,
      onRequestStart: () => { started = true; },
      onRequestSettled: () => { started = false; },
      profileLabel: 'viewport-thumbnail',
    }).then(async (result) => {
      if (disposed || result.skipped) return;
      if (result.response?.ok && result.response.bytes && !result.cleanupError) {
        if (checkedThumbnailSha && result.response.sha256 !== checkedThumbnailSha) {
          failedThumbnailLoads.current.add(upcomingKey);
          setPreviews(current => ({ ...current, [upcomingKey]: {
            ...current[upcomingKey], status: 'error', reason: '候选图像发生变化，请重新检查。',
          } }));
          return;
        }
        const url = await createCandidateThumbnailUrl(createSnapshotPng(result.response.bytes));
        if (disposed) URL.revokeObjectURL(url);
        else rememberThumbnail(upcomingKey, url, result.response.sha256);
        return;
      }
      const error = result.response && !result.response.ok ? result.response.error : null;
      if (error?.code === 'RENDER_CANCELLED') return;
      if (checkedThumbnailSha) {
        failedThumbnailLoads.current.add(upcomingKey);
        setPreviews(current => ({ ...current }));
        return;
      }
      setPreviews((current) => ({ ...current, [upcomingKey]: {
        ...current[upcomingKey],
        status: error?.code === 'TARGET_EMPTY' ? 'blank' : error?.code === 'TARGET_UNSUPPORTED' ? 'unsupported' : 'error',
        reason: error?.message ?? '缩略图读取失败，可以重新检查。',
      } }));
    }).catch(() => {
      if (disposed) return;
      if (checkedThumbnailSha) {
        failedThumbnailLoads.current.add(upcomingKey);
        setPreviews(current => ({ ...current }));
        return;
      }
      setPreviews((current) => ({ ...current, [upcomingKey]: {
        ...current[upcomingKey],
        status: 'error', reason: '缩略图读取失败，可以重新检查。',
      } }));
    });
    return () => {
      disposed = true;
      if (started) void flaStaticSnapshotClient.cancel({
        format: 'fla-static-snapshot-cancel', version: 1, requestId,
      }).catch(() => undefined);
    };
  }, [checkedThumbnailSha, localThumbnailSource, rememberThumbnail, sessionId, upcomingEntry, upcomingKey, upcomingVisibility]);

  const toggleCandidate = (entry: FlaRenderableTargetCatalogEntry): void => {
    if (phase !== 'ready' || importLocked) return;
    const key = flaStaticSnapshotCandidateKey(entry);
    const candidate = candidateById.get(key);
    if (!candidate?.selectable) return;
    onToggleCandidate(describeFlaUnifiedCandidate(candidate), !candidate.checked);
  };

  const selectVisibleSupported = (): void => {
    if (phase !== 'ready' || importLocked) return;
    const visible = visibleGroups.flatMap((group) => group.entries)
      .map((entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry)))
      .flatMap((candidate) => candidate?.selectable ? [candidate] : []);
    onCheckCandidates(visible.map(describeFlaUnifiedCandidate));
  };

  const clearSelection = (): void => {
    onClearCandidates(candidates
      .filter((candidate) => candidate.checked)
      .map(flaUnifiedCandidateSelectionKey));
  };

  const runUnifiedImport = useCallback<FlaUnifiedImportRunner>(async (
    selectedItems,
    currentSnapshot,
    shouldCancel,
    onItemCompleted,
  ): Promise<FlaUnifiedRouteResult> => {
    const selectedByKey = new Map(selectedItems.map((item) => [item.key, item]));
    const selectedCandidates = candidates.filter((candidate) => {
      const item = selectedByKey.get(flaUnifiedCandidateSelectionKey(candidate));
      return candidate.selectable && item && (!item.observedSha256 || item.observedSha256 === candidate.preview.sha256);
    },
    );
    const selectedEntryKeys = new Set(selectedCandidates.map((candidate) => candidate.id));
    const selectedForImport = entries.filter((entry) => selectedEntryKeys.has(flaStaticSnapshotCandidateKey(entry)));
    const missingItems = selectedItems.filter((item) => !selectedCandidates.some((candidate) =>
      flaUnifiedCandidateSelectionKey(candidate) === item.key,
    )).map((item) => ({
      ...item,
      status: 'failed' as const,
      message: candidates.find(candidate => flaUnifiedCandidateSelectionKey(candidate) === item.key)?.preview.reason ??
        '候选预览或帧身份已变化；请重新检查并明确选择后再导入。',
    }));

    if (selectedForImport.length === 0) {
      return {
        items: missingItems,
        snapshot: currentSnapshot,
        stopFollowingRoutes: false,
      };
    }

    onTerminalStateChange?.('importing');
    let receipt: SnapshotImportReceipt;
    try {
      receipt = await runFlaStaticSnapshotBatchImport({
        client: flaStaticSnapshotClient,
        queue: flaStaticSnapshotPreviewQueue,
        selectedEntries: selectedForImport,
        previews,
        sessionId,
        source,
        snapshot: currentSnapshot,
        onImported,
        onProgress: (completedCount) => onItemCompleted?.(completedCount),
        shouldCancel,
      });
    } finally {
      onTerminalStateChange?.('active');
    }
    const selectedByCandidateId = new Map(
      selectedCandidates.map((candidate) => [candidate.id, describeFlaUnifiedCandidate(candidate)]),
    );
    const resultItems = receipt.items.flatMap((item) => {
      const selected = selectedByCandidateId.get(item.key);
      return selected ? [{
        ...selected,
        status: item.status,
        ...(item.baseRevision !== undefined ? { baseRevision: item.baseRevision } : {}),
        ...(item.savedRevision !== undefined ? { savedRevision: item.savedRevision } : {}),
        ...(item.message ? { message: item.message } : {}),
        importedAssetCount: item.status === 'imported' ? 1 : 0,
        duplicateAssetCount: item.status === 'duplicate' ? 1 : 0,
      }] : [];
    });
    return {
      items: [...resultItems, ...missingItems],
      snapshot: {
        ...currentSnapshot,
        project: receipt.finalProject,
        revision: receipt.finalRevision,
      },
      warnings: receipt.warnings,
      stopFollowingRoutes: receipt.requiresRecovery || receipt.recovery !== undefined,
      requiresRecovery: receipt.requiresRecovery,
      cancelled: receipt.cancelled,
    };
  }, [candidates, entries, onImported, onTerminalStateChange, previews, sessionId, source]);

  const runUnifiedImportRef = useRef(runUnifiedImport);
  runUnifiedImportRef.current = runUnifiedImport;
  const registeredImportRunner = useCallback<FlaUnifiedImportRunner>(
    (selectedItems, currentSnapshot, shouldCancel, onItemCompleted) =>
      runUnifiedImportRef.current(selectedItems, currentSnapshot, shouldCancel, onItemCompleted),
    [],
  );
  useEffect(() => {
    onRegisterImportRunner(registeredImportRunner);
    return () => onRegisterImportRunner(null);
  }, [onRegisterImportRunner, registeredImportRunner]);

  const updateCandidateFilter = (filter: FlaStaticSnapshotCandidateFilter): void => {
    const nextGroups = groupFlaStaticSnapshotCandidates(entries, previews, candidateSearch, filter);
    const nextVisibleCandidates = nextGroups.flatMap((group) => group.entries)
      .map((entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry)))
      .filter((candidate) => candidate !== undefined);
    const nextFocusKey = reconcileFlaWorkbenchFocus(
      nextVisibleCandidates,
      candidateSelection.focusedCandidateId,
      phase === 'scanning',
    );
    setCandidateFilter(filter);
    setCandidateSelection((current) => focusFlaWorkbenchCandidate(current, nextFocusKey));
  };

  const updateCandidateSearch = (search: string): void => {
    const nextGroups = groupFlaStaticSnapshotCandidates(entries, previews, search, candidateFilter);
    const nextVisibleCandidates = nextGroups.flatMap((group) => group.entries)
      .map((entry) => candidateById.get(flaStaticSnapshotCandidateKey(entry)))
      .filter((candidate) => candidate !== undefined);
    const nextFocusKey = reconcileFlaWorkbenchFocus(
      nextVisibleCandidates,
      candidateSelection.focusedCandidateId,
      phase === 'scanning',
    );
    setCandidateSearch(search);
    setCandidateSelection((current) => focusFlaWorkbenchCandidate(current, nextFocusKey));
  };

  if (phase === 'loading' || phase === 'error') {
    return (
      <div
        className="fla-snapshot-review fla-render-workbench-panel"
        data-preview-state={phase === 'error' ? 'error' : 'needs-preview'}
        data-testid="fla-snapshot-review"
        data-workbench-panel="snapshot"
        role="note"
      >
        {phase === 'loading'
          ? <p data-testid="fla-snapshot-loading">正在读取候选状态…</p>
          : <p role="alert" data-testid="fla-snapshot-error">{errorMessage || '无法读取 FLA 候选。'}</p>}
      </div>
    );
  }

  if (entries.length === 0 && phase === 'ready') {
    return (
      <div className="fla-snapshot-review fla-render-workbench-panel" data-testid="fla-snapshot-review" role="note">
        <p data-testid="fla-snapshot-empty">这个 FLA 没有发现可检查的图形状态。</p>
      </div>
    );
  }

  const focusedUnavailableEntry = focusedEntry && focusedStatus?.status === 'unsupported'
    ? {
        ...focusedEntry,
        previewSupported: false,
        unsupportedReason: focusedStatus.reason ?? focusedEntry.unsupportedReason ?? '当前无法安全生成预览。',
      }
    : null;
  return (
    <div
      className={`fla-snapshot-review fla-render-workbench-panel${presentation === 'unified-preview' ? ' fla-snapshot-review-unified-preview' : ''}`}
      data-preview-state={phase === 'scanning' ? 'rendering' : 'ready'}
      data-fla-session-id={sessionId}
      data-testid="fla-snapshot-review"
      data-workbench-panel="snapshot"
    >
      <div className="fla-snapshot-workbench" data-testid="fla-snapshot-workbench">
        <aside className="fla-snapshot-source-region" data-testid="fla-snapshot-source-region">
          <section className="fla-snapshot-target-region" aria-labelledby="fla-snapshot-target-heading">
            <header>
              <div>
                <p className="fla-render-panel-kicker">FLA 候选</p>
                <h3 id="fla-snapshot-target-heading">可用素材预览</h3>
              </div>
              <span data-testid="fla-snapshot-target-count">{entries.length} 项</span>
            </header>
            {stage ? (
              <p className="fla-snapshot-stage-fact" data-testid="fla-snapshot-source-facts">
                {stage.width} × {stage.height}
              </p>
            ) : null}
            <p className="fla-snapshot-catalog-summary" data-testid="fla-snapshot-catalog-summary">{checkedCatalogSummary}</p>
            {omittedCandidateCount > 0 ? (
              <div className="fla-snapshot-limit-warning" data-testid="fla-snapshot-catalog-limit">
                <FlaOmittedCatalogDetails key={sessionId} sessionId={sessionId} count={omittedCandidateCount} />
              </div>
            ) : null}
            <label className="fla-snapshot-target-search">
              <span>搜索素材</span>
              <input
                aria-label="搜索候选名称"
                data-testid="fla-snapshot-target-search"
                disabled={importLocked}
                onChange={(event) => updateCandidateSearch(event.currentTarget.value)}
                placeholder="按名称搜索"
                type="search"
                value={candidateSearch}
              />
            </label>
            <div className="fla-snapshot-candidate-tools" aria-label="候选选择工具">
              <button type="button" data-testid="fla-snapshot-select-supported" disabled={phase !== 'ready' || importLocked || visibleSupportedCount === 0} onClick={selectVisibleSupported}>
                选中可预览项
              </button>
              <button type="button" data-testid="fla-snapshot-clear-selection" disabled={phase !== 'ready' || importLocked || selectedCandidateKeys.size === 0} onClick={clearSelection}>
                清空
              </button>
            </div>
            <div className="fla-snapshot-candidate-tools fla-snapshot-candidate-role-filters" aria-label="候选分类" role="group">
              <button
                aria-pressed={candidateFilter === 'all'}
                data-testid="fla-snapshot-filter-all"
                disabled={importLocked}
                onClick={() => updateCandidateFilter('all')}
                type="button"
              >
                全部候选
              </button>
              <button
                aria-pressed={candidateFilter === 'compositions'}
                data-testid="fla-snapshot-filter-compositions"
                disabled={importLocked}
                onClick={() => updateCandidateFilter('compositions')}
                type="button"
              >
                场景组合
              </button>
              <button
                aria-pressed={candidateFilter === 'graphic-states'}
                data-testid="fla-snapshot-filter-graphic-states"
                disabled={importLocked}
                onClick={() => updateCandidateFilter('graphic-states')}
                type="button"
              >
                图形状态
              </button>
            </div>
            {phase === 'scanning' ? (
              <output className="fla-snapshot-scan-progress" data-testid="fla-snapshot-scan-progress" role="status">
                正在逐项检查预览 {scanProgress} / {entries.length}
              </output>
            ) : null}
            <ul className="fla-snapshot-targets fla-snapshot-candidates" data-testid="fla-snapshot-targets">
              {visibleGroups.map((group) => {
                const firstEntry = group.entries[0];
                if (!firstEntry) return null;
                return (
                  <li
                    className={group.duplicate ? 'is-duplicate-group' : undefined}
                    data-status={group.status}
                    data-duplicate={group.duplicate ? 'true' : 'false'}
                    data-testid={`fla-snapshot-candidate-group-${group.key}`}
                    key={group.key}
                  >
                    {group.duplicate ? <small className="fla-snapshot-duplicate-label">画面完全相同 · {group.sourceCount} 个来源</small> : null}
                    {group.entries.map((entry) => {
                      const key = flaStaticSnapshotCandidateKey(entry);
                      const candidate = candidateById.get(key);
                      const candidatePreview = candidate?.preview;
                      const status = candidatePreview?.status === 'verified'
                        ? 'supported'
                        : candidatePreview?.status === 'blank'
                          ? 'blank'
                          : candidatePreview?.status === 'error'
                            ? 'error'
                          : candidatePreview?.status === 'unscanned'
                            ? 'unscanned'
                          : candidatePreview?.status === 'checking'
                            ? 'checking'
                            : 'unsupported';
                      const selectable = Boolean(candidate?.selectable) && phase === 'ready';
                      const label = candidate?.displayLabel ?? flaStaticSnapshotCandidateLabel(entry);
                      const focused = key === effectiveFocusedCandidateKey;
                      return (
                        <div
                          className={`fla-snapshot-candidate-row${focused ? ' is-focused' : ''}`}
                          data-focused={focused ? 'true' : 'false'}
                          data-fla-candidate-id={candidate?.identityKey ?? key}
                          data-preview-supported={selectable ? 'true' : 'false'}
                          data-preview-binding-key={candidatePreview?.bindingKey}
                          data-catalog-preview-supported={entry.previewSupported ? 'true' : 'false'}
                          data-is-blank={entry.isBlank ? 'true' : 'false'}
                          data-catalog-role={flaStaticSnapshotCandidateRole(entry)}
                          data-source-library-item-name={entry.target.sourceLibraryItemName ?? ''}
                          data-source-frame-index={entry.target.selectedFrameIndex ?? 0}
                          data-render-target-id={entry.target.renderTargetId}
                          data-testid={`fla-snapshot-candidate-${key}`}
                          key={key}
                        >
                          <button
                            aria-pressed={focused}
                            className="fla-snapshot-candidate-focus"
                            disabled={importLocked}
                            onClick={() => setCandidateSelection((current) => focusFlaWorkbenchCandidate(current, key))}
                            type="button"
                          >
                            {candidatePreview?.previewUrl ? (
                          <img
                            src={candidatePreview.previewUrl}
                            alt=""
                            onLoad={(event) => {
                              const imageUrl = event.currentTarget.src;
                              const profile = thumbnailImageLoadStartedAtRef.current.get(imageUrl);
                              if (!profile) return;
                              thumbnailImageLoadStartedAtRef.current.delete(imageUrl);
                              finishFlaProfile('ui.thumbnail.image-element-load', profile.startedAt, {
                                candidateIndex: profile.candidateIndex,
                                targetId: profile.targetId,
                              });
                            }}
                            onError={(event) => {
                              const imageUrl = event.currentTarget.src;
                              const profile = thumbnailImageLoadStartedAtRef.current.get(imageUrl);
                              if (!profile) return;
                              thumbnailImageLoadStartedAtRef.current.delete(imageUrl);
                              finishFlaProfile('ui.thumbnail.image-element-error', profile.startedAt, {
                                candidateIndex: profile.candidateIndex,
                                targetId: profile.targetId,
                              });
                            }}
                          />
                            ) : (
                              <span className={`fla-snapshot-candidate-placeholder is-${status}`} aria-hidden="true">
                                {status === 'blank' ? '空白' : status === 'error' ? '加载失败' : status === 'unsupported' ? '不可预览' : status === 'checking' ? '检查中' : status === 'unscanned' ? '未检查' : '预览'}
                              </span>
                            )}
                            <span className="fla-snapshot-candidate-copy">
                              <strong title={entry.target.userLabel}>{label}</strong>
                              <small>{flaStaticSnapshotCandidateKindLabel(entry)}</small>
                            </span>
                          </button>
                          <label className="fla-snapshot-candidate-select">
                            <input
                              aria-label={`选择 ${label}`}
                              checked={candidate?.checked ?? false}
                              disabled={!selectable || importLocked}
                              onChange={() => toggleCandidate(entry)}
                              type="checkbox"
                            />
                            <span className="sr-only">选择素材</span>
                          </label>
                          <span className={`fla-snapshot-candidate-status is-${status}`}>
                            {status === 'supported' ? '可导入' : status === 'blank' ? '空白状态' : status === 'error' ? '加载失败' : status === 'checking' ? '检查中' : status === 'unscanned' ? '未检查' : '不支持'}
                          </span>
                        </div>
                      );
                    })}
                  </li>
                );
              })}
              {visibleGroups.length === 0 ? <li className="fla-snapshot-targets-empty">没有匹配的候选。</li> : null}
            </ul>
          </section>
        </aside>

        <section className="fla-snapshot-preview-region" data-testid="fla-snapshot-preview-region">
          <header className="fla-snapshot-region-heading">
            <h3>{focusedEntry ? '候选预览' : '预览'}</h3>
            <output aria-live="polite" data-preview-state={previewAreaState} data-testid="fla-snapshot-preview-status">
              {!effectiveFocusedCandidateKey ? '无可预览素材' : focusedStatus?.status === 'blank' ? '空白状态' : focusedStatus?.status === 'unsupported' ? '暂不可导入' : focusedPreviewForEntry?.status === 'ready' ? '可导入' : focusedStatus?.status === 'supported' ? '正在加载清晰预览' : phase === 'scanning' ? '正在检查' : '等待检查'}
            </output>
          </header>
          {focusedPreviewForEntry?.status === 'ready' ? (
            <>
              {focusedPreviewForEntry.maskWarning ? <p role="status">部分遮罩内容未显示。{focusedPreviewForEntry.maskWarning}</p> : null}
              {focusedPreviewForEntry.projectionWarning ? <p role="status">跳过了无法投影的图层。{focusedPreviewForEntry.projectionWarning}</p> : null}
              {focusedPreviewForEntry.ikPoseWarning ? <p role="status">跳过了无法读取的骨架动作。{focusedPreviewForEntry.ikPoseWarning}</p> : null}
            </>
          ) : null}
          <div className="fla-snapshot-preview-stage" data-preview-state={previewAreaState} data-testid="fla-snapshot-preview-area">
            {focusedPreviewForEntry?.status !== 'loading' && (focusedPreviewForEntry?.status === 'error' || focusedStatus?.status === 'error') ? (
              <FlaPreviewFailure
                details={focusedPreviewForEntry?.status === 'error' ? focusedPreviewForEntry.message : focusedStatus?.reason ?? '预览失败。'}
                onRetry={() => {
                  if (!effectiveFocusedCandidateIdentityKey || importLocked) return;
                  retryIdentityRef.current = effectiveFocusedCandidateIdentityKey;
                  setPreviewRetry((current) => current + 1);
                }}
                retryDisabled={importLocked || phase !== 'ready'}
                testIdPrefix="fla-snapshot"
              />
            ) : focusedPreviewForEntry?.status === 'ready' ? (
              <img
                alt={focusedEntry ? flaStaticSnapshotCandidateLabel(focusedEntry) : 'FLA 候选预览'}
                data-preview-height={focusedPreviewForEntry.height}
                data-preview-resolution="full"
                data-preview-width={focusedPreviewForEntry.width}
                data-catalog-role={focusedEntry ? flaStaticSnapshotCandidateRole(focusedEntry) : undefined}
                data-render-target-id={focusedEntry?.target.renderTargetId}
                data-source-frame-index={focusedEntry?.target.selectedFrameIndex ?? 0}
                data-source-library-item-name={focusedEntry?.target.sourceLibraryItemName ?? ''}
                data-testid="fla-snapshot-preview-image"
                onError={() => {
                  const candidateId = effectiveFocusedCandidateKey;
                  const identityKey = effectiveFocusedCandidateIdentityKey;
                  const currentPreviewUrl = focusedPreviewUrlRef.current;
                  if (
                    !candidateId || !identityKey || focusedCandidateIdentityKeyRef.current !== identityKey ||
                    !currentPreviewUrl || currentPreviewUrl.key !== identityKey ||
                    currentPreviewUrl.url !== focusedPreviewForEntry.url
                  ) return;
                  markFocusedPreviewUnavailable(
                    candidateId,
                    identityKey,
                    '清晰预览暂时无法显示。此项暂不可导入，请重新检查或返回。',
                  );
                }}
                src={focusedPreviewForEntry.url}
              />
            ) : (
              <div className="fla-snapshot-preview-placeholder" data-testid="fla-snapshot-preview-placeholder" role="status">
                <strong>{!effectiveFocusedCandidateKey ? '无可预览内容' : focusedStatus?.status === 'blank' ? '这是空白状态' : focusedStatus?.status === 'unsupported' ? '此项暂不可导入' : focusedPreviewForEntry?.status === 'loading' || focusedStatus?.status === 'supported' || phase === 'scanning' ? '正在加载预览…' : '选择一个候选查看'}</strong>
                {focusedStatus?.status === 'unsupported' ? <span>{boundedUnsupportedReason(focusedStatus.reason)}</span> : null}
              </div>
            )}
            {focusedPreviewForEntry?.status === 'ready' && focusedPreviewForEntry.symbolChoices?.items.length ? (
              <SymbolVisibilitySelect choices={focusedPreviewForEntry.symbolChoices} visibility={focusedStatus?.symbolVisibility}
                disabled={importLocked || phase !== 'ready'} onChange={changeHiddenSymbol} />
            ) : focusedStatus?.symbolVisibility?.hiddenId &&
              (focusedPreviewForEntry?.status === 'error' || ['blank', 'unsupported', 'error'].includes(focusedStatus.status)) ? (
              <button type="button" disabled={importLocked} onClick={() => changeHiddenSymbol({})}>恢复原图</button>
            ) : null}
          </div>
        </section>

        <aside className="fla-snapshot-details-region" data-testid="fla-snapshot-details-region">
          {focusedUnavailableEntry ? (
            <FlaStageF2UnavailableDetails entry={focusedUnavailableEntry} />
          ) : focusedEntry ? (
            <>
              <h3 title={focusedEntry.target.userLabel}>{flaStaticSnapshotCandidateLabel(focusedEntry)}</h3>
              <dl className="fla-snapshot-details" data-testid="fla-snapshot-details">
                <div><dt>来源类型</dt><dd>{flaStaticSnapshotCandidateKindLabel(focusedEntry)}</dd></div>
                <div><dt>时间线范围</dt><dd>{focusedEntry.target.frameCount} 帧</dd></div>
                <div><dt>当前状态</dt><dd>{focusedStatus?.status === 'supported' ? '可导入' : focusedStatus?.status === 'blank' ? '空白状态' : focusedStatus?.status === 'unsupported' ? '暂不可导入' : '正在检查'}</dd></div>
              </dl>
              <details className="fla-snapshot-compatibility" data-testid="fla-snapshot-compatibility-details">
                <summary>来源详情</summary>
                <dl className="fla-snapshot-detail-more">
                  <div><dt>目标名称</dt><dd title={focusedEntry.target.userLabel}>{focusedEntry.target.userLabel}</dd></div>
                  {focusedEntry.target.sourceLibraryItemName ? <div><dt>源元件</dt><dd title={focusedEntry.target.sourceLibraryItemName}>{focusedEntry.target.sourceLibraryItemName}</dd></div> : null}
                  <div><dt>源帧</dt><dd>{(focusedEntry.target.selectedFrameIndex ?? 0) + 1}</dd></div>
                  <div><dt>目标标识</dt><dd title={focusedEntry.target.renderTargetId}>{focusedEntry.target.renderTargetId}</dd></div>
                </dl>
              </details>
            </>
          ) : (
            <p>选择一个候选以查看来源和状态。</p>
          )}
          <dl className="fla-snapshot-details" data-testid="fla-snapshot-candidate-summary">
            <div><dt>可导入</dt><dd>{verifiedCount}</dd></div>
            <div><dt>不支持</dt><dd>{unsupportedCount}</dd></div>
            <div><dt>空白状态</dt><dd>{blankCount}</dd></div>
            <div><dt>已选择</dt><dd>{selectedEntries.length}</dd></div>
          </dl>
        </aside>
      </div>

      <div className="fla-snapshot-action-bar" data-testid="fla-snapshot-action-bar">
        <div className="fla-snapshot-action-status">
          <strong data-testid="fla-snapshot-action-state">
            {phase === 'scanning' ? `检查候选 ${scanProgress} / ${entries.length}` : `${selectedEntries.length} 项已选`}
          </strong>
          {errorMessage ? <span role="alert" data-testid="fla-snapshot-error">{errorMessage}</span> : null}
        </div>
      </div>
    </div>
  );
}

function createSnapshotPng(bytes: Uint8Array): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: 'image/png' });
}

async function createCandidateThumbnailUrl(png: Blob): Promise<string> {
  const thumbnailStartedAt = startFlaProfile();
  const imageDecodeStartedAt = startFlaProfile();
  const bitmap = await createImageBitmap(png);
  finishFlaProfile('ui.thumbnail.image-bitmap-decode', imageDecodeStartedAt, {
    pngByteLength: png.size,
    width: bitmap.width,
    height: bitmap.height,
  });
  try {
    const maxSide = 160;
    const scale = Math.min(1, maxSide / bitmap.width, maxSide / bitmap.height);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法显示候选预览。');
    const canvasDrawStartedAt = startFlaProfile();
    context.drawImage(bitmap, 0, 0, width, height);
    finishFlaProfile('ui.thumbnail.canvas-draw', canvasDrawStartedAt, { width, height });
    const encodeStartedAt = startFlaProfile();
    const thumbnail = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('无法生成候选缩略图。'));
      }, 'image/png');
    });
    finishFlaProfile('ui.thumbnail.canvas-encode', encodeStartedAt, {
      width,
      height,
      outputByteLength: thumbnail.size,
    });
    const url = URL.createObjectURL(thumbnail);
    finishFlaProfile('ui.thumbnail.create-total', thumbnailStartedAt, {
      pngByteLength: png.size,
      width,
      height,
      outputByteLength: thumbnail.size,
    });
    return url;
  } finally {
    bitmap.close();
  }
}

export async function runFlaStaticSnapshotBatchImport(options: {
  client: FlaStaticSnapshotCatalogClient;
  queue: typeof flaStaticSnapshotPreviewQueue;
  selectedEntries: readonly FlaRenderableTargetCatalogEntry[];
  previews: FlaStaticSnapshotCandidatePreviews;
  sessionId: string;
  source: { basename: string; sha256: string };
  snapshot: EditorProjectSnapshot;
  onImported: (response: FlaStaticSnapshotCommitResponse) => void;
  onProgress: (progress: number) => void;
  shouldCancel?: () => boolean;
}): Promise<SnapshotImportReceipt> {
  const {
    client,
    queue,
    selectedEntries,
    previews,
    sessionId,
    source,
    snapshot,
    onImported,
    onProgress,
    shouldCancel = () => false,
  } = options;
  let currentProject = snapshot.project;
  let currentRevision = snapshot.revision;
  let stopAfterFailure = false;
  let stopReason = '前一项导入未能确认，后续项目未尝试。';
  let cancelled = false;
  let recovery: SnapshotImportReceipt['recovery'];
  const items: SnapshotImportItem[] = [];
  const warnings: string[] = [];

  const reportProgress = (index: number): void => {
    try {
      onProgress(index + 1);
    } catch {
      warnings.push('导入进度显示未能更新；请以本页结果回执为准。');
    }
  };

  for (let index = 0; index < selectedEntries.length; index += 1) {
    if (shouldCancel()) {
      cancelled = true;
      for (let remaining = index; remaining < selectedEntries.length; remaining += 1) {
        const pendingEntry = selectedEntries[remaining];
        if (pendingEntry) {
          items.push({
            key: flaStaticSnapshotCandidateKey(pendingEntry),
            label: flaStaticSnapshotCandidateLabel(pendingEntry),
            status: 'not-attempted',
            message: '已取消后续导入，此项未尝试。',
          });
        }
        reportProgress(remaining);
      }
      break;
    }
    const entry = selectedEntries[index];
    if (!entry) {
      items.push({
        key: `missing-${index}`,
        label: `第 ${index + 1} 项`,
        status: 'failed',
        message: '候选数据缺失，未尝试导入。',
      });
      reportProgress(index);
      continue;
    }

    const key = flaStaticSnapshotCandidateKey(entry);
    const label = flaStaticSnapshotCandidateLabel(entry);
    if (stopAfterFailure) {
      items.push({ key, label, status: 'not-attempted', message: stopReason });
      reportProgress(index);
      continue;
    }

    const knownPreview = previews[key];
    if (knownPreview?.symbolVisibility && knownPreview.status === 'checking') {
      items.push({ key, label, status: 'failed', message: '元件可见性正在更新，请查看新预览后再导入。' });
      reportProgress(index);
      continue;
    }
    let expectedSha256 = knownPreview?.status === 'supported' ? knownPreview.sha256 : undefined;
    if (!expectedSha256 && entry.unchecked && (!knownPreview || knownPreview.status === 'unscanned' || knownPreview.status === 'checking')) {
      const check = await runFlaStaticSnapshotPreviewTransaction(client, {
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: crypto.randomUUID(),
        sessionId,
        target: { ...entry.target, selectedFrameIndex: entry.target.selectedFrameIndex ?? 0 },
      }, queue, undefined, { shouldRun: () => !shouldCancel(), profileLabel: 'commit-check' });
      if (check.response?.ok && check.response.bytes && !check.operationError && !check.cleanupError) {
        expectedSha256 = check.response.sha256;
      } else {
        items.push({ key, label, status: shouldCancel() ? 'not-attempted' : 'failed',
          message: shouldCancel() ? '已取消后续导入，此项未尝试。' :
            check.response && !check.response.ok ? check.response.error.message : '无法检查此候选，未导入。' });
        cancelled ||= shouldCancel();
        reportProgress(index);
        continue;
      }
    }
    if (!expectedSha256) {
      items.push({ key, label, status: 'failed', message: '缺少可用且已检查的预览，未导入。' });
      reportProgress(index);
      continue;
    }

    const requestId = crypto.randomUUID();
    let commitAttempted = false;
    const outcome = await runFlaStaticSnapshotPreviewTransaction(
      client,
      {
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId,
        sessionId,
        symbolVisibility: knownPreview?.symbolVisibility,
        target: {
          ...entry.target,
          selectedFrameIndex: entry.target.selectedFrameIndex ?? 0,
        },
      },
      queue,
      async (preview) => {
        if (!preview.ok || !preview.bytes) {
          return {
            kind: 'preview-failed' as const,
            message: preview.ok ? '重新检查时没有得到预览图像。' : preview.error.message,
          };
        }
        if (preview.sha256 !== expectedSha256) {
          return {
            kind: 'preview-changed' as const,
            message: '候选图像已变化；为避免导入未确认内容，此项未导入。',
          };
        }

        commitAttempted = true;
        const commitStartedAt = startFlaProfile();
        const response = await client.commit({
          format: 'fla-static-snapshot-commit',
          version: 1,
          projectRoot: snapshot.projectRoot,
          project: currentProject,
          baseRevision: currentRevision,
          sessionId,
          confirmedPreviewRequestId: preview.requestId,
          source,
          target: {
            ...entry.target,
            selectedFrameIndex: entry.target.selectedFrameIndex ?? 0,
          },
          preview: {
            sha256: preview.sha256,
            width: preview.width,
            height: preview.height,
            byteLength: preview.bytes.byteLength,
          },
          confirmed: true,
        });
        finishFlaProfile('ui.commit.main-transaction', commitStartedAt, {
          requestId: preview.requestId,
          candidateIndex: index,
          targetId: entry.target.renderTargetId,
          outcome: response.ok ? response.result.status : response.error.code,
        });
        return { kind: 'commit-response' as const, response };
      },
      { profileLabel: 'commit-preview', candidateIndex: index, shouldRun: () => !shouldCancel() },
    );

    if (outcome.skipped && shouldCancel()) {
      cancelled = true;
      items.push({ key, label, status: 'not-attempted', message: '已取消后续导入，此项未尝试。' });
      reportProgress(index);
      continue;
    }
    if (outcome.operationError) {
      const message = commitAttempted
        ? '提交结果无法确认；为避免重复写入，已停止后续导入。请检查素材库后再处理。'
        : outcome.operationError.message || '预览失败，未导入。';
      items.push({ key, label, status: 'failed', message });
      if (commitAttempted) {
        stopAfterFailure = true;
        stopReason = '上一项提交结果无法确认，未继续尝试后续项目。';
      }
    } else if (outcome.value?.kind === 'preview-failed' || outcome.value?.kind === 'preview-changed') {
      items.push({ key, label, status: 'failed', message: outcome.value.message });
    } else if (outcome.value?.kind === 'commit-response' && outcome.value.response.ok) {
      const response = outcome.value.response;
      currentProject = response.project;
      currentRevision = response.savedRevision;
      const item: SnapshotImportItem = {
        key,
        label,
        status: response.result.status === 'imported' ? 'imported' : 'duplicate',
        baseRevision: response.baseRevision,
        savedRevision: response.savedRevision,
        assetId: response.result.assetId,
        assetFileName: response.result.targetFileName,
        message: response.result.message,
      };
      items.push(item);
      try {
        const librarySyncStartedAt = startFlaProfile();
        onImported(response);
        finishFlaProfile('ui.commit.project-store-update', librarySyncStartedAt, {
          candidateIndex: index,
          targetId: entry.target.renderTargetId,
          savedRevision: response.savedRevision,
        });
      } catch {
        item.message = `${item.message ?? ''} 项目已提交，但界面状态同步失败；请勿重复导入，返回素材库核对。`.trim();
        warnings.push('素材已经写入项目，但界面状态同步失败；请勿重复导入，返回素材库核对。');
        stopAfterFailure = true;
        stopReason = '上一项已写入项目，但界面状态未能同步，未继续尝试后续项目。';
      }
    } else if (outcome.value?.kind === 'commit-response' && 'error' in outcome.value.response) {
      const response = outcome.value.response;
      items.push({ key, label, status: 'failed', message: response.error.message });
      recovery = {
        code: response.error.code,
        message: response.error.message,
        residualPaths: response.error.residualPaths,
      };
      stopAfterFailure = true;
      stopReason = '上一项导入失败，未继续提交。';
    } else {
      items.push({ key, label, status: 'failed', message: '未能确认预览结果，此项没有提交。' });
    }

    if (outcome.cleanupError) {
      warnings.push('预览资源清理未完成，已停止后续导入；已经显示为“已新建”或“已复用”的素材不会回滚。请返回素材库核对。');
      const item = items[items.length - 1];
      if (item) item.message = `${item.message ?? ''} 预览资源清理未完成。`.trim();
      stopAfterFailure = true;
      stopReason = '上一项的预览资源未能清理，未继续尝试后续项目。';
    }

    reportProgress(index);
  }

  const partial = items.some((item) => item.status === 'failed' || item.status === 'not-attempted') || warnings.length > 0;
  return {
    selectedCount: selectedEntries.length,
    items,
    partial,
    warnings,
    finalProject: currentProject,
    finalRevision: currentRevision,
    cancelled,
    ...(stopAfterFailure && (!recovery || recovery.code === 'ROLLBACK_FAILED' || (recovery.residualPaths?.length ?? 0) > 0) ? { requiresRecovery: true } : {}),
    ...(recovery ? { recovery } : {}),
  };
}
