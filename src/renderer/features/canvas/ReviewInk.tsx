import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  Layers,
  ScanLine,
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
import { editReviewMarks, intentionalOcclusionStatus } from '../../../domain/services/ReviewMarkService';
import { linkedReworkNotes, recordLinkedRework } from '../../../domain/services/ArsenalNotes';
import { planReviewNeighborTween, reviewNeighborFrames, reviewNeighborParts, type ReviewTweenSide } from '../../../domain/services/ReviewNeighborTweenService';
import type { DialogueSilence } from '../../../shared/dialogue-silence';
import { reviewNeighborImage } from './reviewNeighborImage';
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
  imageForAsset?: (assetId: string) => HTMLImageElement | undefined;
  onionAvailable?: boolean;
  dialogueSilence?: DialogueSilence;
  onPreviewRework?: (draft: Project, startMs: number, fullProject: boolean) => void;
  onCamera: (camera: boolean) => void;
  onClose: () => void;
}
type NeighborGhost = NonNullable<ReturnType<typeof reviewNeighborImage>> & { side: ReviewTweenSide; href: string; frozen?: boolean; sourceHash?: string; sourceHref: string };

/** A single bounded copy of the exact decoded bitmap; no second cache or file access.
 * Its data URI is owned by the proposal and disappears with it, independently of
 * the stage resource session's URL lifecycle. Large/unsupported sources fall back
 * to the currently verified asset URL only while that exact resource survives. */
function freezeNeighborGhost(ghost: NeighborGhost, image: HTMLImageElement): NeighborGhost {
  if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 4_194_304) return ghost;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) return ghost;
    context.drawImage(image, 0, 0);
    const href = canvas.toDataURL('image/png');
    return href.startsWith('data:image/png;base64,') ? { ...ghost, href, frozen: true } : ghost;
  } catch { return ghost; }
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
  imageForAsset,
  onionAvailable = true,
  dialogueSilence,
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
    repairNoteId?: string;
    audioPolicy?: EffectRetimeAudioPolicy;
    standaloneAudioMove?: { clipId: string; startMs: number };
  } | null>(null);
  const [neighborReview, setNeighborReview] = useState<{ markId: string; revision: number; partId?: string;
    plan?: ReturnType<typeof planReviewNeighborTween>; candidate?: NeighborGhost; compareOld?: boolean; targetId?: string }>();
  const active = useRef<Stroke | null>(null);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const marks = shot.reviewMarks ?? [];
  const shown = marks.filter(mark =>
    visibleAt(mark, timeMs, camera) &&
    (!mark.occurrence || (mark.occurrence.sequenceId === activeOccurrence?.sequenceId &&
      mark.occurrence.occurrenceId === activeOccurrence?.occurrenceId &&
      mark.occurrence.takeId === snapshot.project.shotTakes?.find(set => set.shotId === shot.id)?.activeId &&
      mark.occurrence.takeId === activeOccurrence?.takeId)),
  );
  const current = shown.find(mark => mark.id === focus) ?? shown.at(-1);
  const occlusionStatus = useMemo(() => current && intentionalOcclusionStatus(snapshot.project, shot, current), [snapshot.project, shot, current]);
  const occlusionFrame = occlusionStatus?.find(row => row.frame === frameIndexForTimeMs(timeMs, snapshot.project.fps));
  const occlusionReviewCount = occlusionStatus?.filter(row => row.status !== 'registration-unchanged').length ?? 0;
  const canRecognizeOcclusion = current && current.target && current.occurrence &&
    current.occurrence.sequenceId === activeOccurrence?.sequenceId &&
    current.occurrence.occurrenceId === activeOccurrence?.occurrenceId &&
    current.occurrence.takeId === activeOccurrence?.takeId &&
    current.occurrence.takeId === snapshot.project.shotTakes?.find(set => set.shotId === shot.id)?.activeId &&
    ['box', 'ellipse'].includes(current.tool);
  const neighbor = onionAvailable && current && neighborReview?.markId === current.id && neighborReview.targetId === current.target?.layerId &&
      current.timeMs === timeMs ? neighborReview : undefined;
  const sourceMatchesCandidate = Boolean(neighbor?.candidate &&
    snapshot.project.assets.some(asset => asset.id === neighbor.candidate!.assetId && asset.sha256 === neighbor.candidate!.sourceHash) &&
    imageForAsset?.(neighbor.candidate.assetId)?.src === neighbor.candidate.sourceHref);
  const neighborStale = Boolean(neighbor && (neighbor.revision !== snapshot.revision || neighbor.candidate && !sourceMatchesCandidate));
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
    if (!neighborReview) return;
    if (!onionAvailable || neighborReview.markId !== current?.id || neighborReview.targetId !== current.target?.layerId || current.timeMs !== timeMs) {
      setNeighborReview(undefined);
    } else if (neighborReview.revision !== snapshot.revision) {
      if (neighborReview.plan) setProblem('工程已编辑，旧补间未采纳。可对照旧候选、保留现状或重新试演。');
      else setNeighborReview({ ...neighborReview, revision: snapshot.revision });
    }
  }, [snapshot.revision, timeMs, current?.id, current?.timeMs, current?.target?.layerId, camera, onionAvailable, neighborReview]);
  useLayoutEffect(() => {
    setReworkPlan(null);
  }, [snapshot.revision, timeMs, camera, current?.id, activeOccurrence?.occurrenceId]);
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event) ||
        isMenuOrModalKeyboardTarget(event.target) || isEditableKeyboardTarget(event.target)) return;
      event.preventDefault();
      if (active.current) reset();
      else if (neighborReview) setNeighborReview(undefined);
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
  }, [onClose, expanded, reworkPlan, neighborReview]);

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
  const navigable = (mark: ReviewMark) => !mark.occurrence || (occurrences.some(row =>
    row.sequenceId === mark.occurrence?.sequenceId && row.occurrenceId === mark.occurrence?.occurrenceId &&
    row.takeId === mark.occurrence?.takeId) &&
    mark.occurrence.takeId === snapshot.project.shotTakes?.find(set => set.shotId === shot.id)?.activeId);
  const ordered = marks.filter(navigable).sort((a, b) => a.timeMs - b.timeMs);
  const index = current ? ordered.indexOf(current) : -1;
  const jump = (step: number) => {
    const dest = index >= 0 ? ordered[(index + step + ordered.length) % ordered.length]
      : step > 0 ? ordered.find(row => row.timeMs >= timeMs) ?? ordered[0]
      : [...ordered].reverse().find(row => row.timeMs <= timeMs) ?? ordered.at(-1);
    if (!dest) return;
    if (!navigable(dest)) {
      setProblem('历史批注所属出场或演法不在当前视图中，请先切换到原出场及演法。');
      return;
    }
    setProblem('');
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
    setNeighborReview(undefined);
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
  const repairNotes = activeRework ? linkedReworkNotes(snapshot.project, activeRework.plan) : [];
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
        return activeRework.repairNoteId
          ? recordLinkedRework(project, fresh, activeRework.repairNoteId, 'director').project : fresh.project;
      }, '按批注采纳局部改时');
      setReworkPlan(null);
      setProblem('');
    } catch (error) {
      setProblem(error instanceof Error ? error.message : '未能采纳本次返工。');
    }
  };
  const markedLayer = current?.target && shot.layers.find(layer => layer.id === current.target!.layerId);
  let partChoices: ReturnType<typeof reviewNeighborParts> = [];
  let neighborFrames: ReturnType<typeof reviewNeighborFrames> | undefined;
  let neighborError = '';
  if (current?.target && markedLayer && current.timeMs === timeMs && onionAvailable) {
    try {
      neighborFrames = reviewNeighborFrames(snapshot.project, shot.id, current.id);
      if (markedLayer.source.kind === 'character') partChoices = reviewNeighborParts(snapshot.project, shot.id, current.id);
    } catch (cause) { neighborError = cause instanceof Error ? cause.message : '邻帧不可用。'; }
  }
  const canOnion = Boolean(current && neighborFrames && imageForAsset && (markedLayer?.source.kind === 'asset' || partChoices.length));
  const renderGhost = (source: Project, layerId: string, partId: string | undefined, at: number, side: ReviewTweenSide): NeighborGhost | undefined => {
    const sourceShot = source.shots.find(row => row.id === shot.id);
    if (!sourceShot) return undefined;
    try {
      const ghost = reviewNeighborImage(source, sourceShot, layerId, partId, at, camera, dialogueSilence);
      const image = ghost && imageForAsset?.(ghost.assetId);
      const asset = ghost && source.assets.find(asset => asset.id === ghost.assetId);
      return ghost && image?.src ? { ...ghost, side, href: image.src, sourceHref: image.src, sourceHash: asset?.sha256 } : undefined;
    } catch { return undefined; }
  };
  const candidateAvailable = Boolean(neighbor?.candidate && (neighbor.candidate.frozen || sourceMatchesCandidate));
  const ghosts = neighbor && neighborFrames && current?.target ? (['before', 'after'] as const).flatMap(side => {
    const at = side === 'before' ? neighborFrames.beforeMs : neighborFrames.afterMs;
    if (at === undefined || markedLayer?.source.kind === 'character' && !neighbor.partId) return [];
    if (neighbor.plan?.side === side && neighbor.candidate && (!neighborStale || neighbor.compareOld)) {
      return candidateAvailable ? [neighbor.candidate] : [];
    }
    const ghost = renderGhost(snapshot.project, current.target!.layerId, neighbor.partId, at, side);
    return ghost ? [ghost] : [];
  }) : [];
  const openNeighbors = () => {
    if (!canOnion || !current || !isLiveContext()) return;
    setReworkPlan(null); setProblem('');
    if (neighbor) { setNeighborReview(undefined); return; }
    setNeighborReview({ markId: current.id, targetId: current.target?.layerId, revision: snapshot.revision, ...(partChoices.length === 1 ? { partId: partChoices[0]!.id } : {}) });
  };
  const prepareNeighbor = (side: ReviewTweenSide) => {
    if (!neighbor || !current || !isLiveContext() || markedLayer?.source.kind === 'character' && !neighbor.partId) return;
    try {
      const plan = planReviewNeighborTween(snapshot.project, { shotId: shot.id, markId: current.id, partId: neighbor.partId, side });
      const at = side === 'before' ? neighborFrames?.beforeMs : neighborFrames?.afterMs;
      const candidate = at !== undefined && current.target ? renderGhost(plan.project, current.target.layerId, neighbor.partId, at, side) : undefined;
      const image = candidate && imageForAsset?.(candidate.assetId);
      setNeighborReview({ ...neighbor, revision: snapshot.revision, plan,
        candidate: candidate && image ? freezeNeighborGhost(candidate, image) : candidate, compareOld: false });
      setProblem(plan.changes.length ? '' : '该侧没有需要自动衔接的区间；原关键帧保持。');
    } catch (cause) { setProblem(cause instanceof Error ? cause.message : '无法试演补间。'); }
  };
  const applyNeighbor = () => {
    if (!neighbor?.plan?.changes.length || neighborStale || !isLiveContext() || editorProjectStore.getSnapshot() !== snapshot) return;
    try {
      editorProjectStore.updateProject(neighbor.plan.project, neighbor.plan.side === 'before' ? '按批注补前侧位移' : '按批注补后侧位移');
      setNeighborReview(undefined); setProblem('');
    } catch (cause) { setProblem(cause instanceof Error ? cause.message : '本次补间未采纳。'); }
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
      {ghosts.map(ghost => <image key={ghost.side} data-testid={`review-onion-${ghost.side}`} data-time-ms={ghost.timeMs}
        href={ghost.href} width={ghost.width} height={ghost.height} pointerEvents="none" opacity={ghost.opacity * (ghost.side === 'before' ? 0.25 : 0.4)}
        transform={`matrix(${ghost.matrix.a} ${ghost.matrix.b} ${ghost.matrix.c} ${ghost.matrix.d} ${ghost.matrix.tx} ${ghost.matrix.ty})`} />)}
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
      {ordered.length > 0 && <>
        {button('上一条批注', ChevronLeft, () => jump(-1))}
        <output aria-label="当前批注">{index < 0 ? '·' : index + 1} / {ordered.length}</output>
        {button('下一条批注', ChevronRight, () => jump(1))}
      </>}
      {marks.length > ordered.length && <span role="status">另有 {marks.length - ordered.length} 条历史批注，请切换至原出场及演法查看。</span>}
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
        {canRecognizeOcclusion && <Button variant="secondary" onClick={() => commit({ action: 'recognize-occlusion', id: current.id }, '记录有意遮挡')}>记录有意遮挡（仅意图）</Button>}
        {occlusionStatus && <span role="status">有意遮挡记录：{occlusionFrame && `F${occlusionFrame.frame} ${occlusionFrame.status === 'registration-unchanged' ? '登记依赖未变' : occlusionFrame.status === 'needs-review' ? '需复核' : '未知'} · `}{occlusionReviewCount}/{occlusionStatus.length} 帧待核；{occlusionFrame?.historicalPicture ? `历史画格已关联：遮盖 ${occlusionFrame.historicalPicture.coveredPixels}，露出 ${occlusionFrame.historicalPicture.exposedPixels}，未知 ${occlusionFrame.historicalPicture.unknownPixels} 像素；` : ''}不代表当前实际像素已核验。</span>}
        {canCycleTarget && button(`切换批注目标层（${current.target?.name ?? '舞台'}）`, Layers, cycleTarget)}
        {canOnion && button('目标邻帧叠看', ScanLine, openNeighbors, Boolean(neighbor))}
        {current.target && neighborError && <span role="status">{neighborError}</span>}
        {canRework && button('按批注试演', Clock, () => activeRework ? setReworkPlan(null) : openRework(), Boolean(activeRework))}
        {button('移除这条批注', Trash2, () => commit({ action: 'remove', id: current.id }, '移除批注'))}
      </>}
      </>}
      {button('退出批注', X, onClose)}
      {problem && <span role="alert">{problem}</span>}
    </div>
    {neighbor && neighborFrames && <div className="canvas-review-rework" role="region" aria-label="批注邻帧补间" data-canvas-interactive-chrome="true">
      <div className="canvas-review-rework-header"><strong>中心 F{frameIndexForTimeMs(neighborFrames.centerMs)} · 保留手调位置</strong>
        <IconButton variant="secondary" aria-label="关闭邻帧叠看" title="关闭邻帧叠看" icon={<DecorativeIcon icon={X} size={14} />} onClick={() => setNeighborReview(undefined)} /></div>
      {partChoices.length > 0 && <label>限定部件<select value={neighbor.partId ?? ''} onChange={event => {
        setNeighborReview({ ...neighbor, partId: event.currentTarget.value || undefined, plan: undefined, candidate: undefined, compareOld: false }); setProblem('');
      }}><option value="">请选择</option>{partChoices.map(part => <option key={part.id} value={part.id}>{part.name}</option>)}</select></label>}
      <p role="status">{ghosts.map(ghost => `${ghost.side === 'before' ? '前' : '后'} F${frameIndexForTimeMs(ghost.timeMs)}${neighbor.plan?.side === ghost.side ? neighborStale ? neighbor.compareOld ? '（旧候选·只读）' : '（当前手调）' : '（试演）' : ''}`).join(' · ') || '目标邻帧图像不可用'}</p>
      <div className="canvas-review-rework-actions">
        <Button variant="secondary" disabled={neighborFrames.beforeMs === undefined} onClick={() => prepareNeighbor('before')}>试演前侧补间</Button>
        <Button variant="secondary" disabled={neighborFrames.afterMs === undefined} onClick={() => prepareNeighbor('after')}>试演后侧补间</Button>
        {neighbor.plan && <><Button variant="secondary" onClick={() => { setNeighborReview({ ...neighbor, revision: snapshot.revision, plan: undefined, candidate: undefined, compareOld: false }); setProblem(''); }}>{neighborStale ? '保留当前手调' : '保留原版'}</Button>
          {neighborStale ? <>
            {!sourceMatchesCandidate && <span role="status">目标图像资源已变化，旧候选不可直接采纳。</span>}
            {!candidateAvailable && <span role="status">旧候选图像资源已不可用，仅可保留当前手调或重新试演。</span>}
            <Button variant="secondary" disabled={!candidateAvailable && !neighbor.compareOld} onClick={() => setNeighborReview({ ...neighbor, compareOld: !neighbor.compareOld })}>{neighbor.compareOld ? '查看当前手调' : '回看旧候选'}</Button>
            <Button onClick={() => prepareNeighbor(neighbor.plan!.side)}>按当前关键帧重新试演</Button>
          </> : <Button disabled={!neighbor.plan.changes.length || !candidateAvailable} onClick={applyNeighbor}>采纳{neighbor.plan.side === 'before' ? '前侧' : '后侧'}</Button>}</>}

      </div>
    </div>}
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
          {repairNotes.length > 0 && <label>
            自动留修复依据 <select aria-label="关联修复场记" value={activeRework.repairNoteId ?? ''}
              onChange={event => setReworkPlan({ ...activeRework, repairNoteId: event.target.value || undefined })}>
              <option value="">不关联</option>
              {repairNotes.map(note => <option key={note.id} value={note.id}>{note.text}</option>)}
            </select>
            <small>仅在采纳时随本次撤销保存修前修后输入版本与定位，未自动留画面。</small>
          </label>}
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
