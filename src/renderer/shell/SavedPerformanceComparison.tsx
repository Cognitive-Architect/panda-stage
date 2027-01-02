import { useLayoutEffect, useMemo, useState } from 'react';
import type { DirectorReceipt } from '../../shared/desktop-automation-director-api';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import { timelineUiStore, useTimelineCommittedTime } from '../features/timeline/timelineUiStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { scenePreviewStore, useScenePreview } from '../stores/scenePreviewStore';
import { Button, DecorativeIcon, IconButton } from '../ui';
import { reverseDirectorReview } from './desktopAutomationDirector';
import type { DirectorReviewEdit } from './directorReceiptChecks';

interface Props {
  instanceId: number;
  shotId: string;
  revision: number;
  reviewId: string;
  receipt?: DirectorReceipt;
  pending: boolean;
  action?: DirectorReviewEdit;
  onConfirm: () => void;
}

export function SavedPerformanceComparison({ instanceId, shotId, revision, reviewId, receipt, pending, action, onConfirm }: Props) {
  const [showOld, setShowOld] = useState(true);
  const active = useScenePreview();
  const playhead = useTimelineCommittedTime();
  const take = useMemo(() => {
    const current = editorProjectStore.getSnapshot();
    if (!receipt?.savedPerformance || receipt.id !== reviewId || receipt.shotIds[0] !== shotId ||
        current?.revision !== revision || editorProjectStore.getProjectInstanceId() !== instanceId) return;
    const shot = current.project.shots.find(s => s.id === shotId);
    if (!shot) return;
    const previous = reverseDirectorReview(current.project, receipt, action?.kind === 'reverse' ? action.groups : undefined,
      action?.kind === 'reverse' ? action.selection : undefined, action?.kind === 'reverse' ? action.preserveConflicts : undefined);
    if (previous.conflicts.length || previous.project === current.project) return;
    return { project: previous.project, current: current.project, title: receipt.title,
      duration: shot.durationMs, time: receipt.savedPerformance.timeMs };
  }, [receipt, reviewId, revision, instanceId, shotId, action]);

  useLayoutEffect(() => {
    if (take?.time !== undefined) timelineUiStore.seek(take.time, take.duration);
  }, [take]);

  useLayoutEffect(() => {
    if (!take || scenePreviewStore.getSnapshot()) return;
    scenePreviewStore.setPreview({ previewProject: showOld ? take.project : take.current, previewShotId: shotId,
      previewShotName: (showOld ? '改前 · ' : '现在 · ') + take.title, shotIndex: 0, shotCount: 1, followPlayhead: true });
    const own = scenePreviewStore.getSnapshot();
    return () => {
      if (scenePreviewStore.getSnapshot() === own) scenePreviewStore.clear();
    };
  }, [take, showOld, shotId]);

  if (!take || active?.previewProject !== (showOld ? take.project : take.current)) {
    return <p role="alert">无法回看，请重新选择记录。</p>;
  }
  return <>
    <div className="rehearsal-workbench-row">
      <IconButton variant="secondary" aria-label="回看上一帧" title="上一帧" icon={<DecorativeIcon icon={ChevronLeft} />}
        disabled={playhead === 0} onClick={() => timelineUiStore.stepFrame(-1, take.duration)} />
      <output>第 {frameIndexForTimeMs(playhead)} 帧</output>
      <IconButton variant="secondary" aria-label="回看下一帧" title="下一帧" icon={<DecorativeIcon icon={ChevronRight} />}
        disabled={playhead >= take.duration} onClick={() => timelineUiStore.stepFrame(1, take.duration)} />
    </div>
    <Button variant="secondary" onClick={() => setShowOld(value => !value)}>{showOld ? '看现在' : '看改前'}</Button>
    <Button variant="primary" disabled={pending} onClick={onConfirm}>{action?.kind === 'reverse' && action.groups?.some(group => group.kind === 'sound') ? '取回旧声音' : '取回旧动作'}</Button>
  </>;
}
