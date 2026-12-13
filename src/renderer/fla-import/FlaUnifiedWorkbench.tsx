import { Grid2X2, List, Minus, Plus } from 'lucide-react';
import { DecorativeIcon } from '../ui';
import { ResourceBrowserDivider } from '../features/assets/ResourceBrowserDivider';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { FlaUnifiedImportReceipt } from './fla-unified-import';
import { FlaStageGImporting, type FlaStageGImportKind } from './FlaStageGTerminal';
import { readableFlaCandidateLabel, type FlaWorkbenchCandidate } from './fla-workbench-candidates';
import { filterFlaUnifiedCandidates } from './fla-unified-workbench-selection';

const SINGLE_SUCCESS_RECEIPT_DURATION_MS = 2_400;

export interface FlaUnifiedWorkbenchProgress {
  phase: 'loading' | 'scanning' | 'ready' | 'error';
  completed: number;
  total: number;
  omittedCandidateCount: number;
}

interface FlaUnifiedWorkbenchProps {
  candidates: readonly FlaWorkbenchCandidate[];
  allCandidates: readonly FlaWorkbenchCandidate[];
  focusedCandidateIdentityKey: string | null;
  searchText: string;
  selectedOnly: boolean;
  selectedCount: number;
  locked: boolean;
  canImport: boolean;
  importing: boolean;
  importingMessage?: string;
  importKind: FlaStageGImportKind;
  stopAfterCurrentAvailable: boolean;
  stopAfterCurrentRequested: boolean;
  progress: FlaUnifiedWorkbenchProgress;
  receipt: FlaUnifiedImportReceipt | null;
  singleModeSummary: string | null;
  singleImportLabel: string | null;
  singleImportDisabled: boolean;
  showSnapshotPreview: boolean;
  showSequencePreview: boolean;
  selectionEnabled?: boolean;
  candidateSearchLabel?: string;
  candidateListLabel?: string;
  previewSectionLabel?: string;
  previewEmptyTitle?: string;
  previewEmptyDescription?: string;
  previewEmptyContent?: ReactNode;
  previewOverride?: ReactNode;
  previewAuxiliary?: ReactNode;
  candidateEmptyMessage?: string | null;
  graphicKindLabel?: string;
  progressMessage?: string;
  testIdPrefix?: string;
  workbenchClassName?: string;
  contentClassName?: string;
  footerAuxiliary?: ReactNode;
  snapshotPreview: ReactNode;
  sequencePreview: ReactNode;
  onSearchTextChange: (value: string) => void;
  onViewportCandidates?: (identities: readonly string[]) => void;
  onToggleSelectedOnly: () => void;
  onFocusCandidate: (candidate: FlaWorkbenchCandidate) => void;
  onToggleCandidate: (candidate: FlaWorkbenchCandidate, checked: boolean) => void;
  onSelectCurrentResults: () => void;
  onSelectRange?: (candidates: readonly FlaWorkbenchCandidate[]) => void;
  onClearSelection: () => void;
  onImport: () => void;
  onRetryItem?: (key: string) => void;
  retryableKeys?: ReadonlySet<string>;
  onImportFocused: () => void;
  onStopAfterCurrent: () => void;
}

export function FlaUnifiedWorkbench({
  candidates,
  allCandidates,
  focusedCandidateIdentityKey,
  searchText,
  selectedOnly,
  selectedCount,
  locked,
  canImport,
  importing,
  importingMessage,
  importKind,
  stopAfterCurrentAvailable,
  stopAfterCurrentRequested,
  progress,
  receipt,
  singleModeSummary,
  singleImportLabel,
  singleImportDisabled,
  showSnapshotPreview,
  showSequencePreview,
  selectionEnabled = true,
  candidateSearchLabel = '搜索素材',
  candidateListLabel = 'FLA 素材',
  previewSectionLabel = '素材预览',
  previewEmptyTitle,
  previewEmptyDescription,
  previewEmptyContent,
  previewOverride,
  previewAuxiliary,
  candidateEmptyMessage,
  graphicKindLabel = 'Graphic',
  progressMessage,
  testIdPrefix,
  workbenchClassName,
  contentClassName,
  footerAuxiliary,
  snapshotPreview,
  sequencePreview,
  onSearchTextChange,
  onViewportCandidates,
  onToggleSelectedOnly,
  onFocusCandidate,
  onToggleCandidate,
  onSelectCurrentResults,
  onSelectRange,
  onClearSelection,
  onImport,
  onRetryItem,
  retryableKeys,
  onImportFocused,
  onStopAfterCurrent,
}: FlaUnifiedWorkbenchProps): React.JSX.Element {
  const [previewZoom, setPreviewZoom] = useState(1);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [browserPercent, setBrowserPercent] = useState(42);
  const rangeAnchor = useRef<string | null>(null);
  const previewRef = useRef<HTMLElement | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const hasExplicitSelection = selectionEnabled && selectedCount > 0;
  const candidateGridRef = useRef<HTMLUListElement | null>(null);
  const browseScrollTopRef = useRef(0);
  const restoreBrowseScrollRef = useRef(false);
  const visibleCandidates = filterFlaUnifiedCandidates(candidates, searchText, selectedOnly);
  const [pageLimit, setPageLimit] = useState(80);
  const displayedCandidates = visibleCandidates.slice(0, pageLimit);
  useEffect(() => setPageLimit(80), [searchText, selectedOnly]);
  const snapshotRows = displayedCandidates.filter((item) => item.kind === 'snapshot').map((item) => item.identityKey).join('\u0000');
  useEffect(() => {
    const grid = candidateGridRef.current;
    if (!grid || !onViewportCandidates || typeof IntersectionObserver !== 'function') return;
    const nearby = new Set<string>();
    const observer = new IntersectionObserver((records) => {
      for (const { target, isIntersecting } of records) {
        const id = (target as HTMLElement).dataset.candidateIdentity;
        if (!id) continue;
        if (isIntersecting) nearby.add(id);
        else nearby.delete(id);
      }
      onViewportCandidates([...nearby]);
    }, { root: grid, rootMargin: '100px 0px' });
    for (const row of grid.querySelectorAll('[data-candidate-kind="snapshot"]')) observer.observe(row);
    return () => observer.disconnect();
  }, [onViewportCandidates, snapshotRows]);
  const focusedCandidate = candidates.find((candidate) =>
    candidate.identityKey === focusedCandidateIdentityKey,
  ) ?? null;
  const focusedCandidateLabel = focusedCandidate
    ? readableFlaCandidateLabel(focusedCandidate.displayLabel)
    : null;
  const focusedPreviewTargetId = focusedCandidate
    ? focusedCandidate.kind === 'raster'
      ? focusedCandidate.provenance.mediaId
      : focusedCandidate.provenance.renderTargetId
    : null;
  const relatedSnapshot = focusedCandidate?.kind === 'sequence'
    ? allCandidates.find((candidate) => candidate.kind === 'snapshot' &&
      candidate.provenance.renderTargetId === focusedCandidate.provenance.renderTargetId) ?? null
    : null;
  const status = focusedCandidate ? focusedCandidateStatus(focusedCandidate) : null;
  const canZoom = Boolean(focusedCandidate?.preview.previewUrl || showSnapshotPreview || showSequencePreview);
  const testId = (name: string, fallback: string): string => testIdPrefix ? `${testIdPrefix}-${name}` : fallback;

  useLayoutEffect(() => {
    if (selectedOnly) return;
    if (restoreBrowseScrollRef.current && candidateGridRef.current) {
      candidateGridRef.current.scrollTop = browseScrollTopRef.current;
      restoreBrowseScrollRef.current = false;
    }
  }, [selectedOnly, visibleCandidates.length]);

  const toggleSelectedView = (): void => {
    if (!selectedOnly) {
      browseScrollTopRef.current = candidateGridRef.current?.scrollTop ?? 0;
    } else {
      restoreBrowseScrollRef.current = true;
    }
    onToggleSelectedOnly();
  };

  const updateZoom = (delta: number): void => {
    setPreviewZoom((current) => Math.min(2.5, Math.max(0.5, Math.round((current + delta) * 100) / 100)));
  };

  const selectFromCard = (candidate: FlaWorkbenchCandidate, event: React.MouseEvent<HTMLButtonElement>): void => {
    if (locked) return;
    if (selectionEnabled && event.shiftKey && onSelectRange && !selectedOnly) {
      const anchor = visibleCandidates.findIndex((item) => item.identityKey === rangeAnchor.current);
      const end = visibleCandidates.findIndex((item) => item.identityKey === candidate.identityKey);
      if (end >= 0) {
        const start = anchor < 0 ? end : anchor;
        onSelectRange(visibleCandidates.slice(Math.min(start, end), Math.max(start, end) + 1).filter((item) => item.selectable));
      }
      if (anchor < 0) rangeAnchor.current = candidate.identityKey;
    } else {
      rangeAnchor.current = candidate.identityKey;
      if (selectionEnabled && (event.ctrlKey || event.metaKey) && (candidate.selectable || candidate.checked)) {
        onToggleCandidate(candidate, !candidate.checked);
      }
    }
    onFocusCandidate(candidate);
  };

  const renderPreview = (): ReactNode => {
    if (previewOverride !== undefined) return previewOverride;
    if (!focusedCandidate) {
      if (previewEmptyContent !== undefined) return previewEmptyContent;
      return (
        <div className="fla-c03-preview-placeholder" data-testid={testId('preview-empty', 'fla-c03-preview-empty')}>
          <strong>{previewEmptyTitle ?? (progress.phase === 'loading' ? '正在读取素材…' : '选择一个素材查看预览')}</strong>
          <span>{previewEmptyDescription ?? (progress.phase === 'scanning' ? '正在加载素材…' : '单击缩略图只会打开预览。')}</span>
        </div>
      );
    }

    if (focusedCandidate.kind === 'raster' || focusedCandidate.kind === 'graphic') {
      return focusedCandidate.preview.previewUrl ? (
        <img
          alt={focusedCandidate.displayLabel}
          className="fla-c03-preview-image"
          data-preview-candidate-identity={focusedCandidate.identityKey}
          data-preview-target-id={focusedPreviewTargetId ?? undefined}
          data-occurrence-id={focusedCandidate.kind === 'graphic' ? focusedCandidate.provenance.occurrenceId : undefined}
          data-source-address={focusedCandidate.kind === 'graphic' ? focusedCandidate.provenance.sourceAddress ?? '' : undefined}
          data-testid={focusedCandidate.kind === 'graphic'
            ? testId('selected-preview', 'fla-graphic-instance-selected-preview')
            : 'fla-c03-focused-raster-preview'}
          src={focusedCandidate.preview.previewUrl}
          style={{ transform: `scale(${previewZoom})` }}
        />
      ) : <PreviewPlaceholder candidate={focusedCandidate} />;
    }

    if (focusedCandidate.kind === 'snapshot' || focusedCandidate.kind === 'sequence') {
      if (focusedCandidate.kind === 'snapshot' && showSnapshotPreview) return null;
      if (focusedCandidate.kind === 'snapshot' && (!focusedCandidate.selectable || focusedCandidate.unscanned)) {
        return <PreviewPlaceholder candidate={focusedCandidate} />;
      }
      if (focusedCandidate.kind === 'sequence' &&
        ((!focusedCandidate.supported && !focusedCandidate.unscanned) || focusedCandidate.blank || focusedCandidate.preview.status === 'error' || !relatedSnapshot?.selectable)) {
        return <PreviewPlaceholder candidate={focusedCandidate} />;
      }
      return null;
    }
    return <PreviewPlaceholder candidate={focusedCandidate} />;
  };

  return (
    <div
      aria-busy={importing || undefined}
      className={['fla-c03-workbench-content', contentClassName].filter(Boolean).join(' ')}
      data-importing={importing ? 'true' : 'false'}
    >
      <main
        className={['fla-c03-workbench', workbenchClassName].filter(Boolean).join(' ')}
        data-selection-enabled={selectionEnabled ? 'true' : 'false'}
        style={{ '--fla-browser-percent': `${browserPercent}%` } as CSSProperties}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.key === 'Escape' && detailOpen) {
            event.preventDefault();
            event.stopPropagation();
            setPreviewZoom(1);
            setDetailOpen(false);
            candidateGridRef.current?.querySelector<HTMLButtonElement>('.is-focused .fla-c03-candidate-focus')?.focus();
            return;
          }
          if (!selectionEnabled || locked || selectedOnly || !(event.ctrlKey || event.metaKey) ||
              event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
          const target = event.target;
          if (!(target instanceof HTMLElement) || !target.closest('.fla-c03-browser') ||
              target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="menu"]')) return;
          event.preventDefault();
          onSelectCurrentResults();
        }}
        data-sequence-preview={showSequencePreview ? 'true' : undefined}
        data-testid={testId('workbench', 'fla-c03-workbench')}
        inert={importing}
      >
        <section className="fla-c03-browser" aria-label={candidateListLabel}>
          <div className="fla-c03-browser-tools">
            <label className="fla-c03-search">
              <span className="sr-only">{candidateSearchLabel}</span>
              <input
                aria-label={candidateSearchLabel}
                data-testid={testId('search', 'fla-c03-search')}
                disabled={selectedOnly || locked}
                onChange={(event) => onSearchTextChange(event.currentTarget.value)}
                placeholder={selectedOnly ? '返回浏览后继续搜索' : candidateSearchLabel}
                type="search"
                value={searchText}
              />
            </label>
            <button
              aria-label={viewMode === 'grid' ? '切换为列表' : '切换为网格'}
              title={viewMode === 'grid' ? '列表' : '网格'}
              onClick={() => setViewMode((mode) => mode === 'grid' ? 'list' : 'grid')}
              type="button"
            >
              <DecorativeIcon icon={viewMode === 'grid' ? List : Grid2X2} />
            </button>
            {selectionEnabled ? (
              <>
                <button
                  aria-label="全选当前结果"
                  data-testid="fla-c03-select-current-results"
                  disabled={locked || selectedOnly || visibleCandidates.every((candidate) => !candidate.selectable || candidate.checked)}
                  onClick={onSelectCurrentResults}
                  type="button"
                >
                  全选
                </button>
                <button
                  aria-label="清空全部已选素材"
                  data-testid="fla-c03-clear-selection"
                  disabled={locked || selectedCount === 0}
                  onClick={onClearSelection}
                  type="button"
                >
                  清空
                </button>
                <button
                  aria-label={selectedOnly ? '返回浏览' : `查看已选 ${selectedCount}`}
                  aria-pressed={selectedOnly}
                  data-testid="fla-c03-selected-view"
                  disabled={(!selectedOnly && selectedCount === 0) || locked}
                  onClick={toggleSelectedView}
                  type="button"
                >
                  {selectedOnly ? '返回浏览' : `已选 ${selectedCount}`}
                </button>
                {selectedOnly && searchText.trim() ? (
                  <output className="fla-c03-selected-view-status" data-testid="fla-c03-selected-view-status" role="status">
                    正在查看已选 · 搜索已暂停
                  </output>
                ) : null}
              </>
            ) : null}
          </div>

          <output
            aria-live={progress.phase === 'ready' && progress.omittedCandidateCount === 0 ? undefined : 'polite'}
            className="fla-c03-progress"
            data-phase={progress.phase}
            data-testid={testId('catalog-progress', 'fla-c03-catalog-progress')}
          >
            {progressMessage ?? (progress.phase === 'scanning'
              ? '正在加载素材…'
              : progress.phase === 'loading'
                ? '正在加载素材…'
                : progress.phase === 'error'
                  ? '部分素材预览未能读取。'
                  : progress.omittedCandidateCount > 0
                    ? `候选目录读取不完整（尚缺 ${progress.omittedCandidateCount} 项）。`
                    : '')}
          </output>

          <ul
            aria-label={selectedOnly ? '已选择素材' : candidateListLabel}
            className="fla-c03-candidate-grid"
            data-testid={testId('candidates', 'fla-c03-candidate-grid')}
            data-view={selectedOnly ? 'selected' : 'browse'}
            data-layout={viewMode}
            onScroll={(event) => {
              if (!selectedOnly) browseScrollTopRef.current = event.currentTarget.scrollTop;
            }}
            ref={candidateGridRef}
            role="list"
          >
            {displayedCandidates.length > 0 ? displayedCandidates.map((candidate) => {
              const thumbnail = candidatePreviewUrl(candidate, allCandidates);
              const fullItemLabel = candidate.displayLabel;
              const cardLabel = candidate.cardLabel ?? candidate.displayLabel;
              const itemLabel = cardLabel;
              const isUnfocusedSequenceRender = candidate.kind === 'sequence' &&
                candidate.preview.status === 'checking' &&
                candidate.identityKey !== focusedCandidateIdentityKey;
              const statusLabel = isUnfocusedSequenceRender
                ? '生成中…'
                : candidate.kind === 'sequence' &&
                (candidate.preview.status === 'verified' || candidate.preview.status === 'unscanned' || candidate.preview.status === 'checking')
                ? ''
                : candidateStatus(candidate);
              return (
                <li
                  className={`fla-c03-candidate${candidate.identityKey === focusedCandidateIdentityKey ? ' is-focused' : ''}${candidate.checked ? ' is-checked' : ''}`}
                  data-candidate-kind={candidate.kind}
                  data-source-frame-count={candidate.kind === 'snapshot' ? candidate.operation.target.frameCount : undefined}
                  data-candidate-identity={candidate.identityKey}
                  data-occurrence-id={candidate.kind === 'graphic' ? candidate.provenance.occurrenceId : undefined}
                  data-source-address={candidate.kind === 'graphic' ? candidate.provenance.sourceAddress ?? '' : undefined}
                  data-adapter-identity={candidate.kind === 'graphic' ? candidate.provenance.adapterIdentity ?? '' : undefined}
                  data-preview-status={candidate.preview.status}
                  data-selectable={candidate.selectable ? 'true' : 'false'}
                  key={candidate.identityKey}
                  role="listitem"
                >
                  <button
                    aria-label={`预览 ${fullItemLabel}`}
                    aria-pressed={candidate.identityKey === focusedCandidateIdentityKey}
                    className="fla-c03-candidate-focus"
                    data-testid={testId(`candidate-${candidate.id}`, `fla-c03-focus-${candidate.kind}-${candidate.id}`)}
                    onClick={(event) => selectFromCard(candidate, event)}
                    onDoubleClick={(event) => {
                      if (locked || event.ctrlKey || event.metaKey || event.shiftKey) return;
                      setDetailOpen(true);
                      setPreviewZoom(1.25);
                      previewRef.current?.focus();
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      onFocusCandidate(candidate);
                    }}
                    type="button"
                  >
                    <span className="fla-c03-thumbnail">
                      {thumbnail ? (
                        <img alt="" loading="lazy" decoding="async" src={thumbnail} />
                      ) : candidate.kind === 'sequence' && candidate.preview.status === 'checking' ? null : (
                        <span>{thumbnailPlaceholder(candidate)}</span>
                      )}
                    </span>
                    <span className="fla-c03-candidate-copy">
                      <strong title={fullItemLabel}>{itemLabel}</strong>
                      <small className="fla-c03-candidate-kind">
                        {candidate.kind === 'sequence'
                          ? '动画'
                          : candidate.kind === 'graphic'
                            ? `${graphicKindLabel}${candidate.provenance.frameCount === null ? '' : ` · ${candidate.provenance.frameCount} 帧`}`
                            : '图片'}
                      </small>
                      {statusLabel ? (
                        <small
                          title={candidate.preview.reason}
                          data-status={candidate.preview.status}
                          data-testid={isUnfocusedSequenceRender ? `fla-c03-sequence-progress-${candidate.id}` : undefined}
                        >
                          {statusLabel}
                        </small>
                      ) : null}
                    </span>
                  </button>
                  {selectionEnabled ? (
                    <label className="fla-c03-checkbox-hitbox">
                      <input
                        aria-label={`选择 ${fullItemLabel}`}
                        checked={candidate.checked}
                        disabled={(!candidate.selectable && !candidate.checked) || locked}
                        onChange={(event) => {
                          rangeAnchor.current = candidate.identityKey;
                          onToggleCandidate(candidate, event.currentTarget.checked);
                        }}
                        onKeyDown={(event) => {
                          if ((event.key !== ' ' && event.code !== 'Space') || event.repeat) return;
                          event.preventDefault();
                          onToggleCandidate(candidate, !candidate.checked);
                        }}
                        type="checkbox"
                      />
                      <span className="sr-only">选择 {itemLabel}</span>
                    </label>
                  ) : null}
                </li>
              );
            }) : candidateEmptyMessage === null ? null : (
              <li className="fla-c03-empty-state" data-testid={testId('empty-state', 'fla-c03-empty-state')}>
                {candidateEmptyMessage ?? (selectedOnly
                  ? '还没有已选择的素材。'
                  : searchText.trim()
                    ? `没有找到匹配的${candidateListLabel.replace(/ 列表$/u, '')}。`
                    : `暂时没有可显示的${candidateListLabel.replace(/ 列表$/u, '')}。`)}
              </li>
            )}
            {displayedCandidates.length < visibleCandidates.length ? (
              <li className="fla-c03-more-candidates">
                <button onClick={() => setPageLimit((limit) => limit + 80)} type="button">
                  显示更多（{displayedCandidates.length}/{visibleCandidates.length}）
                </button>
              </li>
            ) : null}
          </ul>
        </section>

        <ResourceBrowserDivider value={browserPercent} onChange={setBrowserPercent} />
        <section
          aria-label={previewSectionLabel}
          ref={previewRef}
          tabIndex={-1}
          className="fla-c03-preview"
          data-candidate-kind={focusedCandidate?.kind ?? 'none'}
          data-preview-candidate-identity={focusedCandidate?.identityKey ?? undefined}
          data-preview-status={focusedCandidate?.preview.status ?? 'empty'}
          data-preview-target-id={focusedPreviewTargetId ?? undefined}
          data-sequence-canvas={focusedCandidate?.kind === 'sequence' && showSequencePreview ? 'true' : 'false'}
          data-sequence-preview={showSequencePreview ? 'true' : 'false'}
          data-testid={testId('preview', 'fla-c03-preview')}
          style={{ '--fla-c03-zoom': previewZoom } as CSSProperties}
        >
          <header className="fla-c03-preview-header">
            <div className="fla-c03-preview-title">
              <h2
                data-preview-candidate-identity={focusedCandidate?.identityKey ?? undefined}
                data-preview-owner="focused-candidate"
                data-preview-target-id={focusedPreviewTargetId ?? undefined}
                data-testid={testId('focused-label', 'fla-c03-focused-label')}
              >
                {focusedCandidateLabel ?? '预览'}
              </h2>
              {status ? <output data-testid={testId('focused-status', 'fla-c03-focused-status')}>{status}</output> : null}
            </div>
            <div className="fla-c03-zoom-tools" role="group" aria-label="预览缩放">
              <button aria-label="缩小预览" disabled={!canZoom} onClick={() => updateZoom(-0.25)} type="button"><DecorativeIcon icon={Minus} /></button>
              <button
                aria-label="恢复默认预览大小"
                disabled={!canZoom}
                onClick={() => setPreviewZoom(1)}
                title="恢复默认预览大小"
                type="button"
              >
                适中
              </button>
              <button aria-label="放大预览" disabled={!canZoom} onClick={() => updateZoom(0.25)} type="button"><DecorativeIcon icon={Plus} /></button>
            </div>
          </header>
          <div
            className="fla-c03-preview-stage"
            data-preview-candidate-identity={focusedCandidate?.identityKey ?? undefined}
            data-preview-target-id={focusedPreviewTargetId ?? undefined}
            data-testid={testId('preview-stage', 'fla-c03-preview-stage')}
            style={{ '--fla-c03-zoom': previewZoom } as CSSProperties}
          >
            {renderPreview()}
            <div className="fla-c03-preview-controller-slot" hidden={!showSnapshotPreview}>
              {snapshotPreview}
            </div>
          </div>
          <div
            className="fla-c03-sequence-preview-slot"
            data-testid={testId('sequence-preview-slot', 'fla-c03-sequence-preview-slot')}
            hidden={!showSequencePreview}
          >
            {sequencePreview}
          </div>
          {previewAuxiliary !== undefined ? (
            <div className="fla-c03-preview-auxiliary" data-testid={testId('preview-auxiliary', 'fla-c03-preview-auxiliary')}>
              {previewAuxiliary}
            </div>
          ) : null}
        </section>
      </main>

      {!importing ? <footer className="fla-c03-import-footer" data-testid={testId('footer', 'fla-c03-import-footer')}>
        <div className="fla-c03-footer-summary">
          <strong data-testid={hasExplicitSelection ? 'fla-unified-import-selected-count' : testId('summary', 'fla-single-mode-summary')}>
            {importing
              ? stopAfterCurrentRequested
                ? '当前操作完成后将停止后续导入'
                : hasExplicitSelection ? `正在导入已选 ${selectedCount} 项…` : '正在导入当前素材…'
              : hasExplicitSelection ? `已选择 ${selectedCount} 项` : singleModeSummary ?? '选择一个素材查看预览'}
          </strong>
          {importing ? <span>当前操作结束后停止，已完成的结果会保留。</span> : null}
        </div>
        <div className="fla-c03-footer-actions">
          {footerAuxiliary}
          {importing ? (
            <button
              data-testid="fla-unified-import-stop"
              disabled={stopAfterCurrentRequested}
              onClick={onStopAfterCurrent}
              type="button"
            >
              {stopAfterCurrentRequested ? '已请求停止' : '停止后续导入'}
            </button>
          ) : hasExplicitSelection ? (
            <button
              className="fla-c03-import-primary"
              data-testid="fla-unified-import"
              disabled={!canImport || selectedCount === 0}
              onClick={onImport}
              type="button"
            >
              导入所选 {selectedCount} 项
            </button>
          ) : singleImportLabel ? (
            <button
              className="fla-c03-import-primary"
              data-testid={testId('import', 'fla-single-import')}
              disabled={singleImportDisabled || locked}
              onClick={onImportFocused}
              type="button"
            >
              {singleImportLabel}
            </button>
          ) : null}
        </div>
        {receipt ? <ImportReceipt receipt={receipt} onRetryItem={locked ? undefined : onRetryItem} retryableKeys={retryableKeys} /> : null}
      </footer> : null}
      {importing ? (
        <div className="fla-c03-import-overlay" data-testid="fla-c03-import-overlay">
          <div className="fla-c03-import-overlay-panel">
            <FlaStageGImporting
              importKind={importKind}
              route="unified"
              statusMessage={stopAfterCurrentRequested ? '将在当前项完成后停止' : importingMessage}
            />
            {stopAfterCurrentAvailable || stopAfterCurrentRequested ? (
              <button
                className="fla-c03-import-stop"
                data-testid="fla-unified-import-stop"
                disabled={stopAfterCurrentRequested}
                onClick={onStopAfterCurrent}
                type="button"
              >
                {stopAfterCurrentRequested ? '已请求停止' : '停止导入'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ImportReceipt({ receipt, onRetryItem, retryableKeys }: {
  receipt: FlaUnifiedImportReceipt;
  onRetryItem?: (key: string) => void;
  retryableKeys?: ReadonlySet<string>;
}): React.JSX.Element | null {
  const [dismissedReceipt, setDismissedReceipt] = useState<FlaUnifiedImportReceipt | null>(null);
  const cleanSingleSuccess = isCleanSingleItemSuccess(receipt);
  const hasDiagnostics = receipt.warnings.length > 0 || receipt.items.some((item) => item.message);

  useEffect(() => {
    if (!cleanSingleSuccess) return undefined;
    const timeoutId = window.setTimeout(
      () => setDismissedReceipt(receipt),
      SINGLE_SUCCESS_RECEIPT_DURATION_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [cleanSingleSuccess, receipt]);

  if (cleanSingleSuccess) {
    if (dismissedReceipt === receipt) return null;
    return (
      <output
        aria-live="polite"
        className="fla-c03-receipt-transient"
        data-testid="fla-unified-import-receipt"
        role="status"
      >
        {receiptSummary(receipt)}
      </output>
    );
  }

  return (
    <details
      className="fla-c03-receipt"
      data-partial={receipt.partial ? 'true' : 'false'}
      data-testid="fla-unified-import-receipt"
      open={receipt.partial}
    >
      <summary>
        {receiptSummary(receipt)}
      </summary>
      <div className="fla-c03-receipt-details">
        <output data-testid="fla-unified-import-counts">
          共处理 {receipt.selectedCount} 项；新建素材 {receipt.counts.importedAssets} 项、复用素材 {receipt.counts.duplicateAssets} 项。
        </output>
        {receipt.cancelled ? <span data-testid="fla-unified-import-cancelled">已停止后续导入。</span> : null}
        {receipt.counts.failed > 0 ? (
          <p data-testid="fla-unified-import-review-guidance" role="alert">
            有 {receipt.counts.failed} 项导入结果需要核对。请先检查素材库，避免重复导入。
          </p>
        ) : receipt.warnings.length > 0 ? (
          <p data-testid="fla-unified-import-review-guidance" role="alert">
            导入过程中有需要核对的提示，请展开技术详情。
          </p>
        ) : null}
        {receipt.counts.notAttempted > 0 ? (
          <span data-testid="fla-unified-import-not-attempted">
            {receipt.counts.notAttempted} 项未尝试导入。
          </span>
        ) : null}
        <ul data-testid="fla-unified-import-items">
          {receipt.items.map((item) => (
            <li data-kind={item.kind} data-status={item.status} key={item.key}>
              <strong>{item.label}</strong>
              <span>{item.status === 'imported' ? '已导入' : item.status === 'duplicate' ? '已复用' : item.status === 'failed' ? '失败' : '未尝试'}</span>
              {item.baseRevision !== undefined && item.savedRevision !== undefined
                ? <small>项目版本 {item.baseRevision} → {item.savedRevision}</small>
                : null}
              {item.status === 'failed' && !receipt.requiresRecovery && retryableKeys?.has(item.key) && onRetryItem ? (
                <button type="button" onClick={() => onRetryItem(item.key)}>重试此项</button>
              ) : item.status === 'failed' ? (
                <small>请先检查素材库，再决定下一步，避免重复导入。</small>
              ) : item.status === 'not-attempted' ? (
                <small>此项未尝试导入。</small>
              ) : null}
            </li>
          ))}
        </ul>
        {hasDiagnostics ? (
          <details className="fla-c03-receipt-diagnostics" data-testid="fla-unified-import-diagnostics">
            <summary>技术详情</summary>
            <div>
              {receipt.warnings.length > 0 ? (
                <ul aria-label="导入提示">
                  {receipt.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}
                </ul>
              ) : null}
              {receipt.items.some((item) => item.message) ? (
                <ul aria-label="项目诊断信息">
                  {receipt.items.filter((item) => item.message).map((item) => (
                    <li key={item.key}>
                      <strong>{item.label}</strong>
                      <code>{item.message}</code>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </details>
        ) : null}
      </div>
    </details>
  );
}

export function isCleanSingleItemSuccess(receipt: FlaUnifiedImportReceipt): boolean {
  const [item] = receipt.items;
  if (
    receipt.selectedCount !== 1 ||
    receipt.items.length !== 1 ||
    receipt.partial ||
    receipt.cancelled ||
    receipt.warnings.length > 0 ||
    receipt.counts.failed !== 0 ||
    receipt.counts.notAttempted !== 0 ||
    !item ||
    item.message
  ) return false;
  return item.status === 'imported'
    ? receipt.counts.imported === 1 && receipt.counts.duplicate === 0
    : item.status === 'duplicate' && receipt.counts.imported === 0 && receipt.counts.duplicate === 1;
}

function candidatePreviewUrl(
  candidate: FlaWorkbenchCandidate,
  candidates: readonly FlaWorkbenchCandidate[],
): string | undefined {
  if (candidate.preview.previewUrl) return candidate.preview.previewUrl;
  if (candidate.kind !== 'sequence') return undefined;
  const snapshot = candidates.find((item) => item.kind === 'snapshot' &&
    item.provenance.renderTargetId === candidate.provenance.renderTargetId);
  return snapshot?.preview.previewUrl;
}

function thumbnailPlaceholder(candidate: FlaWorkbenchCandidate): string {
  if (candidate.preview.status === 'blank') return '空白画面';
  if (candidate.preview.status === 'unsupported') return '暂无法预览';
  if (candidate.preview.status === 'error') return '加载失败';
  return candidate.kind === 'sequence' || candidate.preview.status === 'unscanned' ? '预览' : '加载中…';
}

function candidateStatus(candidate: FlaWorkbenchCandidate): string {
  if (candidate.kind === 'graphic' && !candidate.selectable) return '暂不支持导入';
  switch (candidate.preview.status) {
    case 'verified':
      return candidate.kind === 'sequence' ? '已生成' : '';
    case 'checking':
      return candidate.kind === 'sequence' ? '' : '加载中…';
    case 'unscanned':
      return candidate.kind === 'snapshot' && candidate.discovered ? '未检查' : '';
    case 'unsupported':
      return '暂无法预览';
    case 'blank':
      return '空白画面';
    case 'error':
      return '加载失败';
  }
}

function receiptSummary(receipt: FlaUnifiedImportReceipt): string {
  if (receipt.partial) return `部分导入完成：新导入 ${receipt.counts.imported} 项、复用 ${receipt.counts.duplicate} 项、失败 ${receipt.counts.failed} 项、未尝试 ${receipt.counts.notAttempted} 项`;
  if (receipt.selectedCount === 1 && receipt.counts.imported === 1) return '已导入素材库';
  if (receipt.selectedCount === 1 && receipt.counts.duplicate === 1) return '素材已在素材库';
  return `导入完成：新导入 ${receipt.counts.imported} 项、复用 ${receipt.counts.duplicate} 项、失败 ${receipt.counts.failed} 项、未尝试 ${receipt.counts.notAttempted} 项`;
}

function focusedCandidateStatus(candidate: FlaWorkbenchCandidate): string | null {
  if (candidate.kind === 'graphic') {
    if (!candidate.selectable) return '此元件暂不支持导入。';
    return candidate.provenance.frameCount === null ? null : `${candidate.provenance.frameCount} 帧`;
  }
  if (candidate.kind === 'sequence' && candidate.preview.status === 'verified' && candidate.selectable) {
    return null;
  }
  return candidateStatus(candidate) || null;
}

function PreviewPlaceholder({ candidate }: { candidate: FlaWorkbenchCandidate }): React.JSX.Element {
  const reason = candidate.preview.reason ?? (candidate.preview.status === 'blank'
    ? '此项没有可导入的画面。'
    : candidate.preview.status === 'unsupported'
      ? '可以选择其他素材继续。'
      : candidate.preview.status === 'error'
        ? '请重试检查，或选择其他素材。'
        : candidate.kind === 'sequence'
          ? '生成预览后再导入。'
          : '预览生成后会显示在这里。');
  return (
    <div
      className="fla-c03-preview-placeholder"
      data-testid="fla-c03-preview-placeholder"
      role={candidate.preview.status === 'error' ? 'alert' : 'status'}
    >
      <span>{reason}</span>
    </div>
  );
}
