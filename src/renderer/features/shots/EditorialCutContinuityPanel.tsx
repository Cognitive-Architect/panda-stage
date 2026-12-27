import { useContext, useMemo, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import type { Shot } from '../../../domain/models/shot';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import {
  approveEditorialCutContinuity,
  inspectEditorialCutContinuity,
  revokeEditorialCutContinuityApproval,
  type EditorialCutJumpTarget,
  type EditorialCutSideEndpoint,
  type EditorialCutSubjectEvidence,
} from '../../../domain/services/EditorialCutContinuityService';
import { evaluateExportShotAtTime, selectExportDrawingLayers } from '../../../export-renderer/evaluateExportShotAtTime';
import { buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import { CanvasStage } from '../../stage/CanvasStage';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { jumpToEditorialCutTarget } from './editorialCutJump';
import { GenesisScriptContext } from './GenesisScriptContext';

function formatDeltaSummary(subject: EditorialCutSubjectEvidence): string {
  if (subject.status === 'unknown') return subject.reason ?? '无法确认跨镜身份。';
  const m = subject.metrics;
  if (!m) return subject.status === 'within-tolerance' ? '两侧状态在容差内一致。' : '存在跨切差异。';
  if (subject.kind === 'camera') {
    const parts = [`中心 Δ${m.centerDeltaPx ?? 0}px`, `缩放 Δ${m.zoomDelta ?? 0}`];
    if ((m.rotationDeltaDeg ?? 0) > 0) parts.push(`旋转 Δ${m.rotationDeltaDeg}°`);
    return parts.join(' · ');
  }
  const parts: string[] = [];
  if (m.worldDeltaPx !== undefined) parts.push(`世界 Δ${m.worldDeltaPx}px`);
  if (m.displayDeltaPx !== undefined) parts.push(`画幅 Δ${m.displayDeltaPx}px`);
  if ((m.scaleDelta ?? 0) > 0.005) parts.push(`缩放 Δ${m.scaleDelta}`);
  if ((m.rotationDeltaDeg ?? 0) > 0.1) parts.push(`旋转 Δ${m.rotationDeltaDeg}°`);
  if ((m.opacityDelta ?? 0) > 0.05) parts.push(`透明 Δ${m.opacityDelta}`);
  if (m.flipChanged) parts.push('朝向翻转');
  if (m.visibilityChanged) parts.push('显隐变化');
  if (m.expressionChanged) {
    const lExp = subject.leftState?.expressionName ?? '默认';
    const rExp = subject.rightState?.expressionName ?? '默认';
    parts.push(`表情 ${lExp} → ${rExp}`);
  }
  if (m.skinChanged) parts.push('外观皮肤变化');
  if (m.assetChanged) parts.push('画稿素材变化');
  if (m.artworkTransformChanged) parts.push('画稿对位变化');
  if (m.poseChanged) parts.push('骨架姿态变化');
  return parts.join(' · ') || '两侧状态一致';
}

function statusBadge(subject: EditorialCutSubjectEvidence): string {
  if (subject.approvalStatus === 'approved') return '已认可跳切';
  if (subject.approvalStatus === 'stale') return subject.status === 'unknown' ? '认可已过期 · 未知' : '认可已过期';
  if (subject.status === 'within-tolerance') return '衔接一致';
  if (subject.status === 'difference') return '存在差异';
  return '未知';
}

function CutFrameCanvas({
  projectRoot,
  view,
  effectiveShot,
  sideKey,
  side,
  onOpenPreview,
  canPreview,
}: {
  projectRoot: string;
  view: ReturnType<typeof editorialView>;
  effectiveShot: Shot | undefined;
  sideKey: 'left' | 'right';
  side: EditorialCutSideEndpoint;
  onOpenPreview: () => void;
  canPreview: boolean;
}) {
  const title = sideKey === 'left' ? '切前' : '切后';
  const previewLabel = sideKey === 'left' ? '预览切前' : '预览切后';
  const evaluated = useMemo(
    () => (effectiveShot
      ? selectExportDrawingLayers(
          evaluateExportShotAtTime(view, effectiveShot, side.sourceTimeMs, undefined, undefined, undefined, undefined, side.occurrenceId),
        )
      : null),
    [view, effectiveShot, side.sourceTimeMs, side.occurrenceId],
  );
  const imagePlan = useMemo(
    () => (effectiveShot && evaluated ? buildProductPreviewImagePlan(view, effectiveShot, evaluated) : null),
    [view, effectiveShot, evaluated],
  );
  const imageScope = useMemo(
    () => (imagePlan
      ? {
          requiredAssetIds: imagePlan.requiredAssetIds,
          fallbackAssetIds: imagePlan.fallbackAssetIds,
          mouthFallbacks: imagePlan.mouthFallbacks,
          expressionFallbacks: imagePlan.expressionFallbacks,
        }
      : { requiredAssetIds: [] }),
    [imagePlan],
  );
  const assets = useProductPreviewImages(projectRoot, view, imageScope, []);
  const hasDesktopBridge = typeof window !== 'undefined' && Boolean(window.pandaStage?.assets?.readCanvasImage);
  const waitingForAssets = hasDesktopBridge && imageScope.requiredAssetIds.length > 0 && assets.status === 'loading';
  const hasMissing = assets.status === 'error' || (assets.fatalAssetIds?.length ?? 0) > 0;
  const tags: string[] = [side.takeName];
  if (side.pinnedNonActiveTake) tags.push('非当前演法');
  if (side.sharedOccurrenceCount > 1) tags.push(`复用 ${side.sharedOccurrenceCount} 处`);
  if (side.shotFinalized) tags.push('已定稿');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12 }}>
        <strong>{title} · {side.shotName}</strong>
        <button type="button" disabled={!canPreview} onClick={onOpenPreview}>{previewLabel}</button>
      </div>
      <div
        data-cut-side={sideKey}
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: `${view.width} / ${view.height}`,
          minHeight: 108,
          background: 'var(--ui-color-surface-app)',
          overflow: 'hidden',
          borderRadius: 'var(--ui-radius-small)',
          border: '1px solid var(--ui-color-border)',
        }}
      >
        {waitingForAssets ? (
          <p style={{ margin: 8, fontSize: 12, color: 'var(--ui-color-text-muted)' }}>正在加载切点画面…</p>
        ) : hasDesktopBridge && hasMissing ? (
          <p style={{ margin: 8, fontSize: 12, color: 'var(--ui-color-text-muted)' }}>部分素材暂不可加载；仍可核对正式坐标与机位。</p>
        ) : evaluated ? (
          <CanvasStage
            project={view}
            evaluatedShot={evaluated}
            assetUrls={assets.urls}
            camera={side.camera}
            caption={null}
            showStageLabel={false}
          />
        ) : (
          <p style={{ margin: 8, fontSize: 12 }}>无法求值该画格。</p>
        )}
      </div>
      <div style={{ fontSize: 11, color: 'var(--ui-color-text-secondary)' }}>
        输出 F{side.frame}（{side.timeMs}ms）· 源 F{side.sourceFrame}（{side.sourceTimeMs}ms）· {tags.join(' · ')}
      </div>
      {!hasDesktopBridge && hasMissing && (
        <div style={{ fontSize: 11, color: 'var(--ui-color-text-muted)' }}>
          部分素材暂不可加载；仍可核对正式坐标与机位。
        </div>
      )}
    </div>
  );
}

export function EditorialCutContinuityPanel({
  snapshot,
  sequence,
  disabled,
}: {
  snapshot: EditorProjectSnapshot;
  sequence: EditorialSequence;
  disabled: boolean;
}) {
  const actions = useContext(GenesisScriptContext);
  const project = snapshot.project;
  const [open, setOpen] = useState(false);
  const [selectedPair, setSelectedPair] = useState('');
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');

  const cuts = useMemo(() => sequence.occurrences.slice(1).map((right, index) => {
    const left = sequence.occurrences[index]!;
    const leftName = project.shots.find(s => s.id === left.shotId)?.name ?? `镜头 ${index + 1}`;
    const rightName = project.shots.find(s => s.id === right.shotId)?.name ?? `镜头 ${index + 2}`;
    return {
      key: `${left.id}:${right.id}`,
      index,
      leftOccurrenceId: left.id,
      rightOccurrenceId: right.id,
      label: `第 ${index + 1} → ${index + 2} 镜 · ${leftName} → ${rightName}`,
    };
  }), [project.shots, sequence.occurrences]);

  const activeCut = useMemo(
    () => cuts.find(row => row.key === selectedPair) ?? cuts[0],
    [cuts, selectedPair],
  );

  const report = useMemo(
    () => (open && activeCut
      ? inspectEditorialCutContinuity(project, sequence.id, activeCut.leftOccurrenceId, activeCut.rightOccurrenceId)
      : null),
    [open, activeCut, project, sequence.id],
  );

  const view = useMemo(
    () => (open && report?.status === 'ready' ? editorialView(project, sequence.id) : null),
    [open, report?.status, project, sequence.id],
  );

  const effectiveShots = useMemo(() => {
    if (!view || report?.status !== 'ready') return null;
    const spans = editorialClock(view).spans;
    return {
      left: spans.find(span => span.occurrence?.id === report.left.occurrenceId)?.shot,
      right: spans.find(span => span.occurrence?.id === report.right.occurrenceId)?.shot,
    };
  }, [view, report]);

  const draftKey = (subject: EditorialCutSubjectEvidence) =>
    `${project.id}:${sequence.id}:${subject.key}:${subject.scopeDigest}`;

  const guard = () => {
    if (disabled || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重试。');
  };

  const jumpTo = (target: EditorialCutJumpTarget) => {
    try {
      guard();
      if (!jumpToEditorialCutTarget(project, target)) {
        setNotice(target.editBlockReason ?? '找不到对应源镜头或图层。');
        return;
      }
      const warnings: string[] = [];
      if (target.sharedOccurrenceCount > 1) warnings.push(`源镜头被复用 ${target.sharedOccurrenceCount} 处`);
      if (!target.editable && target.editBlockReason) warnings.push(target.editBlockReason);
      setNotice(warnings.length ? `已定位至「${target.shotName}」${target.sourceTimeMs}ms（${warnings.join('；')}）。` : '');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const approveSubject = (subject: EditorialCutSubjectEvidence) => {
    if (!activeCut || !subject.scopeDigest) return;
    const key = draftKey(subject);
    const reason = (reasons[key] ?? '').trim();
    if (!reason) { setNotice('请先填写跳切认可理由。'); return; }
    try {
      guard();
      setNotice('');
      const next = approveEditorialCutContinuity(project, {
        sequenceId: sequence.id,
        leftOccurrenceId: activeCut.leftOccurrenceId,
        rightOccurrenceId: activeCut.rightOccurrenceId,
        subjectKey: subject.key,
        reason,
        expectedScopeDigest: subject.scopeDigest,
      });
      if (next !== project) editorProjectStore.editProject(() => next, '认可跨切跳切');
      setReasons(prev => ({ ...prev, [key]: '' }));
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const revokeSubject = (subject: EditorialCutSubjectEvidence) => {
    if (!activeCut) return;
    try {
      guard();
      setNotice('');
      const next = revokeEditorialCutContinuityApproval(project, {
        sequenceId: sequence.id,
        leftOccurrenceId: activeCut.leftOccurrenceId,
        rightOccurrenceId: activeCut.rightOccurrenceId,
        subjectKey: subject.key,
      });
      editorProjectStore.editProject(() => next, '撤回跨切认可');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const openCutPreview = (side: EditorialCutSideEndpoint) => {
    if (!view || !actions) return;
    try {
      guard();
      const ok = actions.preview(view, side.shotId, 'project', {
        width: view.width,
        height: view.height,
        fit: 'contain',
        startTimeMs: side.timeMs,
        startPaused: true,
      });
      if (!ok) setNotice('请先关闭其他预览后重试。');
      else setNotice('');
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <details
      className="editorial-cut-continuity-panel"
      onToggle={event => setOpen(event.currentTarget.open)}
    >
      <summary>跨切连续性核对</summary>
      <fieldset disabled={disabled}>
        {!cuts.length ? (
          <p>当前序列少于 2 个镜头，暂无相邻切点可核对。</p>
        ) : (
          <>
            <label>
              选择切点
              <select
                value={activeCut?.key ?? ''}
                onChange={event => { setSelectedPair(event.target.value); setNotice(''); }}
              >
                {cuts.map(cut => <option key={cut.key} value={cut.key}>{cut.label}</option>)}
              </select>
            </label>

            {open && report?.status === 'unavailable' && <p>{report.reason}</p>}

            {open && report?.status === 'ready' && view && effectiveShots && (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, margin: '8px 0' }}>
                  <CutFrameCanvas
                    projectRoot={snapshot.projectRoot}
                    view={view}
                    effectiveShot={effectiveShots.left}
                    sideKey="left"
                    side={report.left}
                    canPreview={Boolean(actions)}
                    onOpenPreview={() => openCutPreview(report.left)}
                  />
                  <CutFrameCanvas
                    projectRoot={snapshot.projectRoot}
                    view={view}
                    effectiveShot={effectiveShots.right}
                    sideKey="right"
                    side={report.right}
                    canPreview={Boolean(actions)}
                    onOpenPreview={() => openCutPreview(report.right)}
                  />
                </div>

                <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {report.subjects.map(subject => {
                    const canApprove = subject.status === 'difference' && Boolean(subject.scopeDigest) && subject.approvalStatus !== 'approved';
                    const canRevoke = subject.approvalStatus === 'approved' || subject.approvalStatus === 'stale';
                    const inputKey = draftKey(subject);
                    return (
                      <li
                        key={subject.key}
                        data-subject-key={subject.key}
                        style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 0', borderBottom: '1px solid var(--ui-color-separator)' }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          <strong>{subject.label}</strong>
                          <span>[{statusBadge(subject)}]</span>
                          <span style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>{formatDeltaSummary(subject)}</span>
                        </div>
                        {subject.approvalReason && (
                          <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>理由：{subject.approvalReason}</div>
                        )}
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                          {subject.leftTarget && (
                            <button type="button" onClick={() => jumpTo(subject.leftTarget!)}>定位切前</button>
                          )}
                          {subject.rightTarget && (
                            <button type="button" onClick={() => jumpTo(subject.rightTarget!)}>定位切后</button>
                          )}
                          {canApprove && (
                            <>
                              <input
                                type="text"
                                aria-label={`认可 ${subject.label} 此次跳切的理由`}
                                maxLength={240}
                                placeholder="填写有意跳切理由"
                                value={reasons[inputKey] ?? ''}
                                onChange={event => setReasons(prev => ({ ...prev, [inputKey]: event.target.value }))}
                              />
                              <button type="button" onClick={() => approveSubject(subject)}>认可此次跳切</button>
                            </>
                          )}
                          {canRevoke && (
                            <button type="button" onClick={() => revokeSubject(subject)}>撤回认可</button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </>
        )}
        {notice && <p role="alert">{notice}</p>}
      </fieldset>
    </details>
  );
}
