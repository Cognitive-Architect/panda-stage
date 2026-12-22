import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  Layers,
  MousePointer2,
  Pencil,
  Play,
  RectangleHorizontal,
  Repeat2,
  Trash2,
  X,
} from 'lucide-react';
import type { Point, Project, Shot, ViewportTransform } from '../../../domain';
import type { EffectRetimeAudioPolicy } from '../../../domain/models/effectCue';
import type { ReviewMark } from '../../../domain/models/reviewMark';
import { editReviewMarks } from '../../../domain/services/ReviewMarkService';
import {
  parseReworkDelayFrames,
  planReviewDelayRework,
  type ReviewReworkIndependentOption,
  type ReviewReworkPlan,
} from '../../../domain/services/ReviewReworkService';
import {
  listShotOccurrences,
  pickNextLayerInStack,
  resolveStagePickStack,
  uniqueActiveOccurrence,
} from '../../../domain/services/StagePickService';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../../ui/keyboard';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { reviewPath, reviewPoint, visibleAt } from './reviewInkGeometry';
import './reviewInk.css';

const tools = [
  ['select', '移动对象', MousePointer2], ['ellipse', '画圈', Circle], ['arrow', '箭头', ArrowUpRight],
  ['freehand', '手绘', Pencil], ['box', '画框', RectangleHorizontal],
] as const;

interface Props {
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  instanceId: number;
  camera: boolean;
  timeMs: number;
  transform: ViewportTransform;
  hit: (point: Point) => string | undefined;
  hitStack?: (point: Point) => string[];
  onPreviewRework?: (draft: Project, startMs: number, fullProject: boolean) => void;
  onCamera: (camera: boolean) => void;
  onClose: () => void;
}
type Stroke = { pointer: number; points: Point[]; tool: ReviewMark['tool']; selected: string | null };

function markCenter(mark: Pick<ReviewMark, 'tool' | 'points'>): Point | undefined {
  const first = mark.points[0];
  if (!first) return undefined;
  if (mark.tool === 'arrow') return first;
  if (mark.tool === 'freehand') {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of mark.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }
  const last = mark.points.at(-1);
  if (!last) return first;
  return { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 };
}

export function ReviewInk({
  shot,
  snapshot,
  instanceId,
  timeMs,
  camera,
  transform,
  hit,
  hitStack,
  onPreviewRework,
  onCamera,
  onClose,
}: Props) {
  const [tool, setTool] = useState<ReviewMark['tool'] | 'select'>('ellipse');
  const [focus, setFocus] = useState<string>();
  const [useRange, setUseRange] = useState(false);
  const [problem, setProblem] = useState('');
  const occurrences = listShotOccurrences(snapshot.project, shot.id);
  const [selectedOccurrenceId, setSelectedOccurrenceId] = useState<string>();
  const activeOccurrence = occurrences.length > 1
    ? occurrences.find(occ => occ.occurrenceId === selectedOccurrenceId) ?? occurrences[0]
    : uniqueActiveOccurrence(snapshot.project, shot.id);
  const [reworkPlan, setReworkPlan] = useState<{
    markId: string;
    revision: number;
    plan: ReviewReworkPlan;
    audioPolicy?: EffectRetimeAudioPolicy;
    standaloneAudioMove?: { clipId: string; startMs: number };
  } | null>(null);
  const active = useRef<Stroke | null>(null);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const marks = shot.reviewMarks ?? [];
  const shown = marks.filter(mark =>
    visibleAt(mark, timeMs, camera) &&
    (!activeOccurrence || !mark.occurrence || mark.occurrence.occurrenceId === activeOccurrence.occurrenceId),
  );
  const current = shown.find(mark => mark.id === focus) ?? shown.at(-1);
  const loop = timelineUiStore.getSnapshot().playbackLoopRange;
  const range = loop && loop.startMs <= timeMs && loop.endMs > timeMs ? loop : null;
  const { scale, offsetX, offsetY, logical, container } = transform;
  const compact = container.height < 165 || container.width < 502;
  const side = compact && offsetX >= 246 && container.height >= 105;
  const [expanded, setExpanded] = useState(false);
  const folded = compact && !side && !expanded;
  const reset = () => { active.current = null; setDraft(null); };
  useLayoutEffect(reset, [snapshot.revision, timeMs, camera, scale, offsetX, offsetY, tool]);
  useLayoutEffect(() => {
    setReworkPlan(null);
  }, [snapshot.revision, timeMs, camera, current?.id, activeOccurrence?.occurrenceId]);
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event) ||
        isMenuOrModalKeyboardTarget(event.target) || isEditableKeyboardTarget(event.target)) return;
      event.preventDefault();
      if (active.current) reset();
      else if (reworkPlan) setReworkPlan(null);
      else if (expanded) setExpanded(false);
      else onClose();
    };
    window.addEventListener('blur', reset);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('keydown', escape, true);
    };
  }, [onClose, expanded, reworkPlan]);

  function isLiveContext() {
    return editorProjectStore.getProjectInstanceId() === instanceId &&
      shotStore.getCurrentShotId() === shot.id &&
      editorProjectStore.getSnapshot()?.revision === snapshot.revision &&
      timeMs === timelineUiStore.getSnapshot().currentTimeMs;
  }

  function commit(edit: Parameters<typeof editReviewMarks>[2], label: string) {
    if (!isLiveContext()) return;
    try {
      const next = editorProjectStore.editProject(project => editReviewMarks(project, shot.id, edit), label);
      if (edit.action === 'add') setFocus(next.shots.find(s => s.id === shot.id)?.reviewMarks?.at(-1)?.id);
      setProblem('');
    } catch (error) { setProblem(error instanceof Error ? error.message : '批注没有保存。'); }
  }
  function saveNote(value: string) {
    if (current && value.trim() !== (current.text ?? '')) {
      commit({ action: 'text', id: current.id, text: value }, '修改批注');
    }
  }
  const point = (event: PointerEvent<SVGSVGElement>) => reviewPoint(event, event.currentTarget.getBoundingClientRect(), logical);
  function down(event: PointerEvent<SVGSVGElement>) {
    if (tool === 'select' || event.button !== 0 || active.current) return;
    setExpanded(false);
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { tool, pointer: event.pointerId, points: [point(event)], selected: selectionStore.getSelectedLayerId() };
    setDraft(active.current);
  }
  function move(event: PointerEvent<SVGSVGElement>, finish = false) {
    const stroke = active.current;
    if (!stroke || stroke.pointer !== event.pointerId) return;
    const a = stroke.points[0]!, prev = stroke.points.at(-1)!, b = point(event);
    if (!finish && Math.hypot(b.x - prev.x, b.y - prev.y) * scale < 2) return;
    const points = stroke.tool === 'freehand' ? [...stroke.points, b] : [a, b];
    if (!finish) {
      active.current = { ...stroke, points };
      setDraft(active.current);
      return;
    }
    reset();
    if (stroke.selected !== selectionStore.getSelectedLayerId() ||
      !points.some(p => Math.hypot(p.x - a.x, p.y - a.y) * scale >= 3)) return;
    const center = markCenter({ tool: stroke.tool, points }) ?? a;
    const layerId = stroke.selected ?? hit(center);
    const occurrence = activeOccurrence
      ? {
          sequenceId: activeOccurrence.sequenceId,
          occurrenceId: activeOccurrence.occurrenceId,
          ...(activeOccurrence.takeId ? { takeId: activeOccurrence.takeId } : {}),
        }
      : undefined;
    commit({ action: 'add', tool: stroke.tool, points, timeMs, camera,
      ...(occurrence && { occurrence }),
      ...(layerId && layerId !== shot.backgroundLayerId && { layerId }),
      ...(useRange && range && { range: { startMs: range.startMs, endMs: range.endMs } }),
    }, '画导演批注');
  }
  const ordered = [...marks].sort((a, b) => a.timeMs - b.timeMs);
  const index = current ? ordered.indexOf(current) : -1;
  const jump = (step: number) => {
    const dest = index >= 0 ? ordered[(index + step + ordered.length) % ordered.length]
      : step > 0 ? ordered.find(row => row.timeMs >= timeMs) ?? ordered[0]
      : [...ordered].reverse().find(row => row.timeMs <= timeMs) ?? ordered.at(-1);
    if (!dest) return;
    setFocus(dest.id);
    if (dest.occurrence) setSelectedOccurrenceId(dest.occurrence.occurrenceId);
    if (Boolean(dest.camera) !== camera) onCamera(Boolean(dest.camera));
    timelineUiStore.seek(dest.timeMs, shot.durationMs);
    if (dest.target && shot.layers.some(layer => layer.id === dest.target!.layerId)) selectionStore.select(dest.target.layerId);
  };
  const currentCenter = current ? markCenter(current) : undefined;
  const overlapStack = (() => {
    if (!current || !currentCenter) return [];
    if (current.occurrence) {
      try {
        return resolveStagePickStack({
          project: snapshot.project,
          shotId: shot.id,
          timeMs: current.timeMs,
          point: currentCenter,
          throughCamera: Boolean(current.camera),
          location: current.occurrence,
        }).items.map(item => item.layerId);
      } catch {
        return [];
      }
    }
    return hitStack ? hitStack(currentCenter).filter(id => id !== shot.backgroundLayerId) : [];
  })();
  const canCycleTarget = Boolean(current && overlapStack.length > 1);
  const cycleTarget = () => {
    if (!current || overlapStack.length <= 1) return;
    const nextId = pickNextLayerInStack(overlapStack, current.target?.layerId);
    if (!nextId) return;
    selectionStore.select(nextId);
    commit({ action: 'target', id: current.id, layerId: nextId }, '切换批注目标层');
  };
  const canRework = Boolean(current?.text && parseReworkDelayFrames(current.text) !== null);
  const markLocation = (mark: ReviewMark) => mark.occurrence ?? activeOccurrence;
  const openRework = (option?: ReviewReworkIndependentOption) => {
    if (!current || !isLiveContext()) return;
    const plan = planReviewDelayRework(snapshot.project, {
      shotId: shot.id,
      markId: current.id,
      location: markLocation(current),
      ...(option?.audioPolicy ? { audioPolicy: option.audioPolicy } : {}),
      ...(option?.standaloneAudioMove ? { standaloneAudioMove: option.standaloneAudioMove } : {}),
    });
    setReworkPlan({
      markId: current.id,
      revision: snapshot.revision,
      plan,
      ...(option?.audioPolicy ? { audioPolicy: option.audioPolicy } : {}),
      ...(option?.standaloneAudioMove ? { standaloneAudioMove: option.standaloneAudioMove } : {}),
    });
    setProblem('');
  };
  const activeRework = reworkPlan && current && reworkPlan.markId === current.id && reworkPlan.revision === snapshot.revision
    ? reworkPlan
    : null;
  const applyRework = () => {
    if (!activeRework || !isLiveContext() || activeRework.plan.status !== 'ready') return;
    const targetMark = marks.find(row => row.id === activeRework.markId);
    if (!targetMark) return;
    try {
      editorProjectStore.editProject(project => {
        const fresh = planReviewDelayRework(project, {
          shotId: shot.id,
          markId: activeRework.markId,
          location: markLocation(targetMark),
          ...(activeRework.audioPolicy ? { audioPolicy: activeRework.audioPolicy } : {}),
          ...(activeRework.standaloneAudioMove ? { standaloneAudioMove: activeRework.standaloneAudioMove } : {}),
        });
        if (fresh.status !== 'ready') {
          throw new Error(fresh.conflicts[0]?.message ?? '返工方案已失效，未写入工程。');
        }
        return fresh.project;
      }, '按批注采纳局部改时');
      setReworkPlan(null);
      setProblem('');
    } catch (error) {
      setProblem(error instanceof Error ? error.message : '未能采纳本次返工。');
    }
  };
  const button = (title: string, icon: typeof Pencil, click: () => void, pressed?: boolean) =>
    <IconButton key={title} variant="secondary" aria-label={title}
      title={title === '移动对象' ? '移动对象 · 记录当前时刻的图层关键帧' : title} aria-pressed={pressed}
      icon={<DecorativeIcon icon={icon} size={15} />} onClick={click} />;
  return <>
    <svg className="canvas-review-ink" data-testid="review-ink" aria-label="导演批注绘图区"
      style={{ left: offsetX, top: offsetY, width: logical.width * scale, height: logical.height * scale,
        pointerEvents: tool === 'select' ? 'none' : 'auto' }}
      viewBox={`0 0 ${logical.width} ${logical.height}`} fill="none" strokeWidth={2.7 / scale}
      strokeLinecap="round" strokeLinejoin="round" onPointerDown={down} onPointerMove={event => move(event)}
      onPointerUp={event => move(event, true)} onPointerCancel={reset} onLostPointerCapture={reset}>
      {shown.map(mark => <path key={mark.id} d={reviewPath(mark.tool, mark.points, scale)}
        opacity={!draft && mark === current ? 1 : 0.7} />)}
      {draft && <path d={reviewPath(draft.tool, draft.points, scale)} />}
    </svg>
    <div className="canvas-review-tools canvas-viewport-navigation" role="group" aria-label="导演批注工具"
      data-canvas-interactive-chrome="true" data-compact={compact} data-side={side}>
      {compact && !side && button('批注工具', tools.find(([key]) => key === tool)![2], () => setExpanded(!expanded), expanded)}
      {!folded && <>
      {tools.map(([key, title, icon]) => button(title, icon, () => { setTool(key); setExpanded(false); }, tool === key))}
      {range && button('标在循环区间', Repeat2, () => setUseRange(!useRange), useRange)}
      {occurrences.length > 1 && (
        <select aria-label="选择出场" value={activeOccurrence?.occurrenceId ?? ''}
          onChange={event => setSelectedOccurrenceId(event.currentTarget.value)}>
          {occurrences.map(occ => (
            <option key={occ.occurrenceId} value={occ.occurrenceId}>第 {occ.index} 次出场</option>
          ))}
        </select>
      )}
      {marks.length > 0 && <>
        {button('上一条批注', ChevronLeft, () => jump(-1))}
        <output aria-label="当前批注">{index < 0 ? '·' : index + 1} / {marks.length}</output>
        {button('下一条批注', ChevronRight, () => jump(1))}
      </>}
      {current && <>
        <input key={current.id + ':' + (current.text ?? '')} aria-label="批注内容" placeholder="写批注" maxLength={500}
          title={`第 ${frameIndexForTimeMs(current.timeMs)} 帧 ${current.target?.name ?? ''}`}
          defaultValue={current.text} onKeyDown={event => {
            if (isImeComposingEvent(event.nativeEvent)) return;
            if (event.key === 'Enter' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's')) {
              saveNote(event.currentTarget.value);
            }
            if (event.key === 'Escape') event.currentTarget.value = current.text ?? '';
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.stopPropagation();
              event.preventDefault();
              event.currentTarget.blur();
              setExpanded(false);
            }
          }}
          onBlur={event => saveNote(event.currentTarget.value)} />
        {canCycleTarget && button(`切换批注目标层（${current.target?.name ?? '舞台'}）`, Layers, cycleTarget)}
        {canRework && button('按批注试演', Clock, () => activeRework ? setReworkPlan(null) : openRework(), Boolean(activeRework))}
        {button('移除这条批注', Trash2, () => commit({ action: 'remove', id: current.id }, '移除批注'))}
      </>}
      </>}
      {button('退出批注', X, onClose)}
      {problem && <span role="alert">{problem}</span>}
    </div>
    {activeRework && (
      <div className="canvas-review-rework" role="region" aria-label="批注改时试演" data-canvas-interactive-chrome="true">
        <div className="canvas-review-rework-header">
          <strong>
            {activeRework.plan.layerName ? `${activeRework.plan.layerName} · ` : ''}
            {activeRework.plan.deltaFrames > 0 ? '晚' : '早'} {Math.abs(activeRework.plan.deltaFrames)} 帧
            （{activeRework.plan.deltaMs >= 0 ? '+' : ''}{activeRework.plan.deltaMs} ms）
          </strong>
          <IconButton variant="secondary" aria-label="关闭试演" title="关闭试演"
            icon={<DecorativeIcon icon={X} size={14} />} onClick={() => setReworkPlan(null)} />
        </div>
        <div className="canvas-review-rework-body">
          {activeRework.plan.moving.length > 0 && (
            <p className="canvas-review-rework-line">
              <span>随动：</span>
              {activeRework.plan.moving.map(item =>
                item.beforeMs !== undefined && item.afterMs !== undefined && item.beforeMs !== item.afterMs
                  ? `${item.label} ${item.beforeMs}→${item.afterMs} ms`
                  : item.label,
              ).join('、')}
            </p>
          )}
          {activeRework.plan.preserved.length > 0 && (
            <p className="canvas-review-rework-line">
              <span>保留：</span>
              {activeRework.plan.preserved.map(item => item.label).slice(0, 6).join('、')}
            </p>
          )}
          {activeRework.plan.conflicts.map((conflict, i) => (
            <p key={i} className="canvas-review-rework-conflict" role="alert">
              {conflict.actionLabel}：{conflict.message}
            </p>
          ))}
          {activeRework.plan.independentOptions.length > 0 && (
            <div className="canvas-review-rework-options">
              {activeRework.plan.independentOptions.map(option => (
                <Button key={option.id} variant="secondary" onClick={() => openRework(option)}>
                  {option.label}
                </Button>
              ))}
            </div>
          )}
        </div>
        <div className="canvas-review-rework-actions">
          {onPreviewRework && activeRework.plan.status === 'ready' && (
            <Button variant="secondary" onClick={() =>
              onPreviewRework(
                activeRework.plan.project,
                activeRework.plan.adjacentContext.fullProjectPreview
                  ? activeRework.plan.adjacentContext.projectPreviewStartMs
                  : activeRework.plan.adjacentContext.previewWindow.startMs,
                activeRework.plan.adjacentContext.fullProjectPreview,
              )}>
              <DecorativeIcon icon={Play} size={14} /> 试听预览
            </Button>
          )}
          <Button variant="secondary" onClick={() => setReworkPlan(null)}>取消</Button>
          <Button disabled={activeRework.plan.status !== 'ready'} onClick={applyRework}>采纳这一拍</Button>
        </div>
      </div>
    )}
  </>;
}
