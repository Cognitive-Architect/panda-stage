import { cancelLayeredPsdImport, runningLayeredPsdOperation, pendingLayeredPsdOperation, runLayeredPsdImport } from './layeredPsdImportFlow';
import { shotStore } from '../../stores/shotStore';
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { FileArchive, FolderInput, X } from 'lucide-react';
import type {
  AssetImportResponse,
} from '../../../shared/asset-import-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { DecorativeIcon } from '../../ui';
import {
  applyAssetImportResponse,
} from './applyAssetImportResponse';
import type { AssetMetadataBatchOutcome } from './assetMetadataQueue';
import {
  createAssetImportFeedback,
  createAssetImportProgressFeedback,
  importedAudioFeedbackDetails,
  type AssetImportFeedback,
} from './assetImportFeedback';
import { useAssetDrop, type AssetDropHandlers } from './useAssetDrop';
import { useImportFeedbackDismiss } from './useImportFeedbackDismiss';

export interface AssetImportPanelProps {
  ref?: Ref<AssetDropHandlers>;
  snapshot: EditorProjectSnapshot | null;
  importRequestToken?: number;
  onImportFla: () => void;
  onImportFromProject?: () => void;
  onOpenLocalLibrary?: () => void;
  compact?: boolean;
  showFlaAction?: boolean;
  onImportedAudioAssets?: (
    assetIds: readonly string[],
  ) => Promise<AssetMetadataBatchOutcome>;
}

export function selectImportedAudioAssetIds(
  response: AssetImportResponse,
): string[] {
  if (
    !response.ok ||
    response.status !== 'completed' ||
    !response.projectChanged
  ) {
    return [];
  }
  return response.results.flatMap((result) =>
    result.status === 'imported' && result.asset?.kind === 'audio'
      ? [result.asset.id]
      : [],
  );
}

interface ActiveImport {
  id: number;
  projectRoot: string;
  projectId: string;
}

type VisibleAssetImportFeedback = AssetImportFeedback & { id: number };

export function AssetImportPanel({
  ref,
  snapshot,
  importRequestToken,
  onImportFla,
  onImportFromProject,
  onOpenLocalLibrary,
  compact = false,
  showFlaAction = true,
  onImportedAudioAssets,
}: AssetImportPanelProps): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] =
    useState<VisibleAssetImportFeedback | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const requestId = useRef(0);
  const progressTimer = useRef<number | null>(null);
  const projectIdentity = useRef(
    `${snapshot?.projectRoot ?? ''}\u0000${snapshot?.project.id ?? ''}`,
  );

  const clearProgressTimer = useCallback((): void => {
    if (progressTimer.current !== null) {
      window.clearTimeout(progressTimer.current);
      progressTimer.current = null;
    }
  }, []);

  const clearFeedback = useCallback((): void => {
    clearProgressTimer();
    setFeedback(null);
    setDetailsOpen(false);
  }, [clearProgressTimer]);

  const beginImport = useCallback((): ActiveImport | null => {
    const current = editorProjectStore.getSnapshot();
    if (!current) return null;
    requestId.current += 1;
    clearFeedback();
    setBusy(true);
    return {
      id: requestId.current,
      projectRoot: current.projectRoot,
      projectId: current.project.id,
    };
  }, [clearFeedback]);

  const isCurrentImport = useCallback((request: ActiveImport): boolean => {
    const current = editorProjectStore.getSnapshot();
    return Boolean(
      requestId.current === request.id &&
        current?.projectRoot === request.projectRoot &&
        current.project.id === request.projectId,
    );
  }, []);

  const showFeedback = useCallback(
    (
      request: ActiveImport,
      nextFeedback: AssetImportFeedback | null,
    ): void => {
      if (!isCurrentImport(request)) return;
      clearProgressTimer();
      setDetailsOpen(false);
      setFeedback(
        nextFeedback ? { ...nextFeedback, id: request.id } : null,
      );
    },
    [clearProgressTimer, isCurrentImport],
  );

  const showError = useCallback(
    (request: ActiveImport, message: string): void => {
      showFeedback(request, {
        kind: 'error',
        summary: message,
        details: [{ sourceName: '导入操作', message }],
        dismissAfterMs: null,
      });
    },
    [showFeedback],
  );

  const dismissFeedback = useCallback((id: number): void => {
    setFeedback((current) => current?.id === id ? null : current);
    setDetailsOpen(false);
  }, []);
  const feedbackDismissHandlers = useImportFeedbackDismiss(
    feedback?.id ?? null,
    feedback?.dismissAfterMs ?? null,
    dismissFeedback,
  );

  useEffect(() => {
    const nextIdentity =
      `${snapshot?.projectRoot ?? ''}\u0000${snapshot?.project.id ?? ''}`;
    if (projectIdentity.current === nextIdentity) return;
    projectIdentity.current = nextIdentity;
    requestId.current += 1;
    setBusy(false);
    clearFeedback();
  }, [clearFeedback, snapshot?.project.id, snapshot?.projectRoot]);

  useEffect(() => {
    return () => {
      requestId.current += 1;
      clearProgressTimer();
    };
  }, [clearProgressTimer]);

  const applyResponse = useCallback(
    async (
      response: AssetImportResponse,
      request: ActiveImport,
    ): Promise<void> => {
      clearProgressTimer();
      if (!isCurrentImport(request)) return;
      const outcome = applyAssetImportResponse(
        response,
        editorProjectStore,
      );
      if (response.ok && response.status === 'cancelled') {
        showFeedback(request, null);
        return;
      }

      const importedAudioIds = selectImportedAudioAssetIds(response);
      let audioFailures: ReturnType<typeof importedAudioFeedbackDetails> = [];
      if (importedAudioIds.length > 0 && onImportedAudioAssets) {
        progressTimer.current = window.setTimeout(() => {
          progressTimer.current = null;
          showFeedback(request, {
            ...createAssetImportProgressFeedback(),
            summary: '正在分析导入音频的时长…',
          });
        }, 350);
        const metadata = await onImportedAudioAssets(importedAudioIds);
        clearProgressTimer();
        if (!isCurrentImport(request)) return;
        if (metadata.stopped) {
          showFeedback(request, null);
          return;
        }
        audioFailures = importedAudioFeedbackDetails(
          response.ok ? response.results : [],
          metadata.failures,
        );
      }
      showFeedback(
        request,
        createAssetImportFeedback(response, outcome.status, audioFailures),
      );
    },
    [
      clearProgressTimer,
      isCurrentImport,
      onImportedAudioAssets,
      showFeedback,
    ],
  );

  const chooseFiles = useCallback(async (referenceRange?: { startMs: number; endMs: number }): Promise<void> => {
    const request = beginImport();
    if (!request) return;
    try {
      const current = editorProjectStore.getSnapshot();
      if (!current || !isCurrentImport(request)) return;
      await applyResponse(
        await window.pandaStage.assets.choose({
          projectRoot: current.projectRoot,
          project: current.project,
          baseRevision: current.revision,
          ...(referenceRange ? { referenceRange } : {}),
        }),
        request,
      );
    } catch (error) {
      if (isCurrentImport(request)) {
        showError(
          request,
          error instanceof Error ? error.message : '素材导入失败。',
        );
      }
    } finally {
      if (requestId.current === request.id) setBusy(false);
    }
  }, [applyResponse, beginImport, isCurrentImport, showError]);

  const lastImportRequest = useRef(importRequestToken ?? 0);
  useEffect(() => {
    if (
      importRequestToken === undefined ||
      importRequestToken === lastImportRequest.current
    ) {
      return;
    }
    lastImportRequest.current = importRequestToken;
    void chooseFiles();
  }, [chooseFiles, importRequestToken]);

  const importDroppedFiles = useCallback(
    async (files: readonly File[]): Promise<void> => {
      const request = beginImport();
      if (!request) return;
      progressTimer.current = window.setTimeout(() => {
        progressTimer.current = null;
        showFeedback(request, createAssetImportProgressFeedback());
      }, 400);
      try {
        const current = editorProjectStore.getSnapshot();
        if (!current || !isCurrentImport(request)) return;
        await applyResponse(
          await window.pandaStage.assets.importDropped(
            {
              projectRoot: current.projectRoot,
              project: current.project,
              baseRevision: current.revision,
            },
            files,
          ),
          request,
        );
      } catch (error) {
        if (isCurrentImport(request)) {
          showError(
            request,
            error instanceof Error ? error.message : '拖入素材失败。',
          );
        }
      } finally {
        clearProgressTimer();
        if (requestId.current === request.id) setBusy(false);
      }
    },
    [
      applyResponse,
      beginImport,
      clearProgressTimer,
      isCurrentImport,
      showError,
      showFeedback,
    ],
  );
  const dropHandlers = useAssetDrop(
    busy || snapshot === null,
    importDroppedFiles,
  );
  useImperativeHandle(ref, () => dropHandlers, [dropHandlers]);

  const feedbackPortal =
    feedback && typeof document !== 'undefined'
      ? createPortal(
          <aside
            aria-live={
              feedback.kind === 'warning' || feedback.kind === 'error'
                ? 'assertive'
                : 'polite'
            }
            className={`asset-import-feedback asset-import-feedback-${feedback.kind}${compact ? ' asset-import-feedback-compact' : ''}`}
            data-testid="asset-import-feedback"
            data-feedback-kind={feedback.kind}
            {...feedbackDismissHandlers}
            role={
              feedback.kind === 'warning' || feedback.kind === 'error'
                ? 'alert'
                : 'status'
            }
          >
            <p className="asset-import-feedback-summary">{feedback.summary}</p>
            <div className="asset-import-feedback-actions">
              {feedback.details.length > 0 ? (
                <button
                  aria-controls="asset-import-feedback-details"
                  aria-expanded={detailsOpen}
                  className="asset-import-feedback-details-toggle"
                  onClick={() => setDetailsOpen((open) => !open)}
                  type="button"
                >
                  {detailsOpen ? '收起详情' : '查看详情'}
                </button>
              ) : null}
              <button
                aria-label="关闭导入提示"
                className="asset-import-feedback-close"
                data-testid="asset-import-feedback-close"
                onClick={clearFeedback}
                type="button"
              >
                <X aria-hidden="true" size={18} />
              </button>
            </div>
            {detailsOpen && feedback.details.length > 0 ? (
              <div
                className="asset-import-feedback-details"
                data-testid="asset-import-feedback-details"
                id="asset-import-feedback-details"
              >
                <ul>
                  {feedback.details.map((detail, index) => (
                    <li key={`${detail.sourceName}:${index}`}>
                      <strong>{detail.sourceName}</strong>
                      <span>{detail.message}</span>
                    </li>
                  ))}
                </ul>
                <p>检查文件后可重新导入；音频时长问题可在素材详情中重试。</p>
              </div>
            ) : null}
          </aside>,
          document.body,
        )
      : null;

  const [psdMessage, setPsdMessage] = useState('');
  const psdBridge = typeof window === 'undefined' ? undefined : window.pandaStage?.autorig;
  const pendingPsd = pendingLayeredPsdOperation(editorProjectStore.getProjectInstanceId());
  const runningPsd = runningLayeredPsdOperation(editorProjectStore.getProjectInstanceId());
  const importPsd = async () => {
    if (!psdBridge) return;
    const live = editorProjectStore.getEditingSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    const shotId = shotStore.getCurrentShotId();
    if (!live?.projectRoot || openInstanceId === null || !shotId || busy) return;
    setBusy(true);
    setPsdMessage('');
    try {
      const result = await runLayeredPsdImport(psdBridge.importLayeredPsd, { projectRoot: live.projectRoot,
        project: live.project, shotId, baseRevision: live.revision, openInstanceId,
        operationId: pendingPsd ?? crypto.randomUUID() });
      if (!result || editorProjectStore.getProjectInstanceId() !== openInstanceId) return;
      setPsdMessage(result.ok ? ['已导入可编辑拆件，原 PSD 未改动。', ...result.warnings,
        ...result.omitted.map(row => row.name + '：' + row.reason)].join(' ') : result.message);
    } catch (cause) { setPsdMessage(cause instanceof Error ? cause.message : 'PSD 导入未完成。'); }
    finally { setBusy(false); }
  };
  const [referenceStart, setReferenceStart] = useState(0);
  const [referenceEnd, setReferenceEnd] = useState(1);
  return (
    <>
      <section
        className={[
          'asset-import-panel',
          compact ? 'asset-import-panel-compact' : '',
        ].filter(Boolean).join(' ')}
        aria-labelledby="asset-import-heading"
        {...dropHandlers}
      >
        <div className="asset-import-heading">
          <div>
            <p className="eyebrow">安全素材导入</p>
            <h2 id="asset-import-heading">导入项目素材</h2>
          </div>
          <span className="asset-import-header-note">使用工作区顶部“导入素材”</span>
        </div>
        <details>
          <summary>导入参考片段</summary>
          <label>起点（秒） <input type="number" min={0} step={0.001} value={referenceStart}
            onChange={event => setReferenceStart(event.currentTarget.valueAsNumber || 0)} /></label>
          <label>终点（秒） <input type="number" min={0} step={0.001} value={referenceEnd}
            onChange={event => setReferenceEnd(event.currentTarget.valueAsNumber || 0)} /></label>
          <button type="button" disabled={!snapshot || busy || referenceStart < 0 || referenceEnd <= referenceStart ||
            referenceEnd - referenceStart > 60 || referenceEnd > 86400} onClick={() => void chooseFiles({
            startMs: Math.round(referenceStart * 1000), endMs: Math.round(referenceEnd * 1000),
          })}>选择参考文件</button>
        </details>
        {psdBridge && <div className="asset-import-actions">
          <button className="asset-import-fla-button" type="button" disabled={!snapshot || (busy && !runningPsd)}
            onClick={() => runningPsd
              ? void cancelLayeredPsdImport(psdBridge.cancelJob, runningPsd, setPsdMessage)
              : void importPsd()}><DecorativeIcon icon={FileArchive} size={18} />
            <span>{runningPsd ? '取消 PSD 导入' : pendingPsd ? '查询 PSD 导入结果' : '导入分层 PSD 角色'}</span></button>
          {psdMessage && <p role="status">{psdMessage}</p>}
        </div>}
        {showFlaAction ? (
          <div className="asset-import-actions">
            <button
              className="asset-import-fla-button"
              data-testid="asset-import-fla"
              disabled={snapshot === null || busy}
              onClick={onImportFla}
              type="button"
            >
              <DecorativeIcon icon={FileArchive} size={18} />
              <span>导入 FLA</span>
            </button>
            <span>打开 FLA 后可先预览并选择需要的素材，确认导入前不会修改项目。</span>
            {onImportFromProject ? (
              <button
                className="asset-import-fla-button"
                data-testid="asset-import-from-project"
                disabled={snapshot === null || busy}
                onClick={onImportFromProject}
                type="button"
              >
                <DecorativeIcon icon={FolderInput} size={18} />
                <span>从其他工程导入</span>
              </button>
            ) : null}
            {onOpenLocalLibrary && <button type="button" className="asset-import-fla-button"
              disabled={!snapshot || busy} onClick={onOpenLocalLibrary}>本地资源库…</button>}
          </div>
        ) : null}
        {!snapshot ? (
          <p className="asset-import-drop">请先打开一个 .pandastage 项目。</p>
        ) : null}
      </section>
      {feedbackPortal}
    </>
  );
}
