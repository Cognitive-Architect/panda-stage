import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, Circle, MousePointer2, Pencil, RectangleHorizontal, Repeat2, Trash2, X } from 'lucide-react';
import type { Point, Shot, ViewportTransform } from '../../../domain';
import type { ReviewMark } from '../../../domain/models/reviewMark';
import { editReviewMarks } from '../../../domain/services/ReviewMarkService';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { DecorativeIcon, IconButton } from '../../ui';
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
  onCamera: (camera: boolean) => void;
  onClose: () => void;
}
type Stroke = { pointer: number; points: Point[]; tool: ReviewMark['tool']; selected: string | null };

export function ReviewInk({ shot, snapshot, instanceId, timeMs, camera, transform, hit, onCamera, onClose }: Props) {
  const [tool, setTool] = useState<ReviewMark['tool'] | 'select'>('ellipse');
  const [focus, setFocus] = useState<string>();
  const [useRange, setUseRange] = useState(false);
  const [problem, setProblem] = useState('');
  const active = useRef<Stroke | null>(null);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const marks = shot.reviewMarks ?? [];
  const shown = marks.filter(mark => visibleAt(mark, timeMs, camera));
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
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event) ||
        isMenuOrModalKeyboardTarget(event.target) || isEditableKeyboardTarget(event.target)) return;
      event.preventDefault();
      if (active.current) reset();
      else if (expanded) setExpanded(false);
      else onClose();
    };
    window.addEventListener('blur', reset);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('keydown', escape, true);
    };
  }, [onClose, expanded]);

  function commit(edit: Parameters<typeof editReviewMarks>[2], label: string) {
    if (editorProjectStore.getProjectInstanceId() !== instanceId || shotStore.getCurrentShotId() !== shot.id ||
      editorProjectStore.getSnapshot()?.revision !== snapshot.revision || timeMs !== timelineUiStore.getSnapshot().currentTimeMs) return;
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
    const center = stroke.tool === 'arrow' ? a : { x: (b.x + a.x) / 2, y: (b.y + a.y) / 2 };
    const layerId = stroke.selected ?? hit(center);
    commit({ action: 'add', tool: stroke.tool, points, timeMs, camera,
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
    if (Boolean(dest.camera) !== camera) onCamera(Boolean(dest.camera));
    timelineUiStore.seek(dest.timeMs, shot.durationMs);
    if (dest.target && shot.layers.some(layer => layer.id === dest.target!.layerId)) selectionStore.select(dest.target.layerId);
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
      {marks.length > 0 && <>
        {button('上一条批注', ChevronLeft, () => jump(-1))}
        <output aria-label="当前批注">{index < 0 ? '·' : index + 1} / {marks.length}</output>
        {button('下一条批注', ChevronRight, () => jump(1))}
      </>}
      {current && <>
        <input key={current.id + ':' + (current.text ?? '')} aria-label="批注内容" placeholder="写批注" maxLength={500}
          title={`第 ${frameIndexForTimeMs(current.timeMs) + 1} 帧 ${current.target?.name ?? ''}`}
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
        {button('移除这条批注', Trash2, () => commit({ action: 'remove', id: current.id }, '移除批注'))}
      </>}
      </>}
      {button('退出批注', X, onClose)}
      {problem && <span role="alert">{problem}</span>}
    </div>
  </>;
}
