import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { planClipGroupMove, type Shot, type TimelineClipRef } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, timelineTimeSelectionKey, type TimelineTimeSelectionRef } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../../ui/keyboard';
import { commitClipGroupMove } from './timelineClipActions';
import { applyMixedTimelineShift, planMixedTimelineShift, timelineClipRefsForTimeItems } from './timelineMixedShift';
import { collectShotSnapCandidates, resolveTimelineSnap } from './timelineSnapping';
import { timelineUiStore } from './timelineUiStore';

type ClipItem = Extract<TimelineTimeSelectionRef, { kind: 'clip' }>;
const hitSelector = '[data-timeline-clip-id], [data-key-id], [data-timeline-summary-keys]';
const separateControl = '[data-timeline-clip-control], [data-action-trim], .timeline-action-menu, .dialogue-clip-handle, .timeline-audio-trim-handle, .standalone-audio-trim';

export function timelineTimeHits(
  stack: HTMLElement,
  keys: ReadonlyMap<string, TimelineTimeSelectionRef>,
) {
  return [...stack.querySelectorAll<HTMLElement>(hitSelector)].flatMap((element) => {
    const id = element.dataset.timelineClipId;
    const clipKind = element.dataset.timelineClipKind as ClipItem['clipKind'] | undefined;
    const layerId = element.dataset.timelineClipLayer;
    const refs: readonly TimelineTimeSelectionRef[] = id && clipKind
      ? [{ kind: 'clip', clipKind, clipId: id, ...(layerId ? { layerId } : {}) }]
      : (element.dataset.timelineSummaryKeys?.split(' ') ?? [element.dataset.keyId ?? ''])
          .flatMap((keyId) => {
            const key = keys.get(keyId);
            return key ? [key] : [];
          });
    return refs.length ? [{ element, refs }] : [];
  });
}

/** Keep the legacy single-inspector dialogue view in sync for dialogue-only operations. */
export function mirrorDialogueOnlySelection(shot: Shot, previous: readonly TimelineTimeSelectionRef[]) {
  const items = selectionStore.getSelectedTimeItems();
  const isVoice = (item: TimelineTimeSelectionRef): item is ClipItem =>
    item.kind === 'clip' && (item.clipKind === 'dialogue' || item.clipKind === 'dialogue-audio');
  if (items.length === 0) {
    if (previous.length > 0 && previous.every(isVoice)) dialogueSelectionStore.clear();
    return;
  }
  if (!items.every(isVoice)) return; // A mixed selection must not take over the layer inspector.
  dialogueSelectionStore.setSelection(items.flatMap((item) => item.clipKind === 'dialogue'
    ? [item.clipId]
    : shot.dialogues.filter((dialogue) => dialogue.audioClipId === item.clipId).map(({ id }) => id)));
}

interface Session {
  element: HTMLDivElement;
  pointerId: number;
  originX: number;
  anchorMs: number;
  anchor: TimelineTimeSelectionRef;
  focusElement: HTMLElement;
  scale: number;
  snapshot: EditorProjectSnapshot;
  instanceId: number | null;
  shot: Shot;
  items: readonly TimelineTimeSelectionRef[];
  originalSelection: readonly TimelineTimeSelectionRef[];
  clips: readonly TimelineClipRef[];
  mixed: boolean;
  boxes: readonly { left: number; top: number; width: number; height: number }[];
  moved: boolean;
  delta: number | null;
}

export function useTimelineGroupDrag({
  snapshot, shot, instanceId, pixelsPerMs, disabled, scope, keys, openInspector,
}: {
  snapshot: EditorProjectSnapshot | null;
  shot: Shot | null;
  instanceId: number | null;
  pixelsPerMs: number;
  disabled: boolean;
  scope: string;
  keys: ReadonlyMap<string, TimelineTimeSelectionRef>;
  openInspector?: () => void;
}) {
  const active = useRef<Session | null>(null);
  const consumeClick = useRef(false);
  const [preview, setPreview] = useState<{ boxes: Session['boxes']; offset: number; deltaMs: number } | null>(null);
  const [error, setError] = useState('');

  const clear = () => {
    const session = active.current;
    if (!session) return;
    active.current = null;
    setPreview(null);
    timelineUiStore.setSnapGuideTimeMs(null);
    if (session.element.hasPointerCapture(session.pointerId)) {
      session.element.releasePointerCapture(session.pointerId);
    }
  };

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !active.current || event.defaultPrevented ||
        isImeComposingEvent(event) || isEditableKeyboardTarget(event.target) ||
        isMenuOrModalKeyboardTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      clear();
      setError('');
    };
    const blur = () => { clear(); setError(''); };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', blur);
      clear();
    };
  }, [snapshot, instanceId, shot, disabled, scope, pixelsPerMs]);

  function onPointerDownCapture(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || active.current) return;
    consumeClick.current = false;
    if (disabled || !snapshot || !shot || pixelsPerMs <= 0 || !(event.target instanceof Element)) return;
    if (event.target.closest(separateControl)) return;
    const element = event.currentTarget;
    const target = event.target.closest<HTMLElement>(hitSelector);
    if (!target || !element.contains(target)) return;
    setError('');
    const hits = timelineTimeHits(element, keys);
    const anchor = hits.find((hit) => hit.element === target);
    if (!anchor) return;
    const anchorClip = anchor.refs.find((ref): ref is ClipItem => ref.kind === 'clip');
    const originalSelection = selectionStore.getSelectedTimeItems();
    const selectedIds = new Set(originalSelection.map(timelineTimeSelectionKey));
    const anchorSelected = anchor.refs.every((ref) => selectedIds.has(timelineTimeSelectionKey(ref)));
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      if (!anchorClip) return; // Existing precise-key modifier semantics.
      event.stopPropagation();
      consumeClick.current = true;
      if (event.shiftKey) {
        const lane = target.closest('[data-track-content], .timeline-lane-content');
        const laneClips = hits.filter((hit) => lane && lane.contains(hit.element))
          .sort((a, b) => Number(a.element.dataset.startMs) - Number(b.element.dataset.startMs))
          .flatMap((hit) => hit.refs.filter((ref): ref is ClipItem => ref.kind === 'clip'));
        const start = laneClips.findIndex((ref) => timelineTimeSelectionKey(ref) === selectionStore.getTimeSelectionAnchorId());
        const end = laneClips.findIndex((ref) => timelineTimeSelectionKey(ref) === timelineTimeSelectionKey(anchorClip));
        const range = start < 0 || end < 0
          ? [anchorClip]
          : laneClips.slice(Math.min(start, end), Math.max(start, end) + 1);
        if (anchorClip.clipKind === 'dialogue' &&
          originalSelection.every((item) => item.kind === 'clip' && item.clipKind === 'dialogue')) {
          selectionStore.selectTimeItems(range, { anchorId: timelineTimeSelectionKey(anchorClip) });
        } else selectionStore.addTimeItems(range);
      } else {
        selectionStore.toggleTimeItem(anchorClip);
        if (anchorSelected) {
          if (anchorClip.clipKind === 'character-action' && selectionStore.getSelectedCharacterActionId() === anchorClip.clipId) {
            selectionStore.selectCharacterAction(null);
          } else if ((anchorClip.clipKind === 'bgm' || anchorClip.clipKind === 'sfx') &&
            audioClipSelectionStore.getSelectedAudioClipId() === anchorClip.clipId) {
            audioClipSelectionStore.clear();
          } else if (anchorClip.clipKind === 'dialogue' && dialogueSelectionStore.getSelectedDialogueId() === anchorClip.clipId) {
            dialogueSelectionStore.clear();
          }
        }
      }
      mirrorDialogueOnlySelection(shot, originalSelection);
      return;
    }
    if (anchorClip && !anchorSelected) selectionStore.selectTimeItems([anchorClip]);
    const capturedSelection = selectionStore.getSelectedTimeItems();
    const visibleIds = new Set(hits.flatMap((hit) => hit.refs.map(timelineTimeSelectionKey)));
    const items = anchorSelected
      ? originalSelection.filter((ref) => visibleIds.has(timelineTimeSelectionKey(ref)))
      : anchor.refs;
    const mixed = items.some((item) => item.kind === 'property-key');
    if (!items.some((item) => item.kind === 'clip') ||
        items.length < 2) return;
    if (target.closest('[aria-disabled="true"]') ||
        (event.target.closest('button') as HTMLButtonElement | null)?.disabled) return;

    event.preventDefault();
    event.stopPropagation();
    consumeClick.current = true;
    const anchorMs = Number(target.dataset.timeMs ?? target.dataset.startMs);
    try {
      const clips = timelineClipRefsForTimeItems(snapshot.project, shot.id, items);
      if (!Number.isFinite(anchorMs) || clips.length === 0) return;
      const itemIds = new Set(items.map(timelineTimeSelectionKey));
      const bounds = element.getBoundingClientRect();
      const boxes = hits.filter((hit) => hit.refs.some((ref) => itemIds.has(timelineTimeSelectionKey(ref))))
        .map(({ element: item }) => {
          const rect = item.getBoundingClientRect();
          return { left: rect.left - bounds.left, top: rect.top - bounds.top, width: rect.width, height: rect.height };
        });
      element.setPointerCapture(event.pointerId);
      const focusElement = event.target.closest<HTMLElement>('button, [tabindex]') ?? target;
      active.current = { element, pointerId: event.pointerId, originX: event.clientX, anchorMs,
        anchor: anchorClip ?? anchor.refs[0]!, focusElement,
        scale: pixelsPerMs, snapshot, instanceId, shot, items, originalSelection: capturedSelection, clips, mixed, boxes, moved: false, delta: null };
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '这些片段不能一起移动。');
    }
  }

  function onPointerMoveCapture(event: PointerEvent<HTMLDivElement>) {
    const session = active.current;
    if (!session || event.pointerId !== session.pointerId) return;
    event.stopPropagation();
    const dx = event.clientX - session.originX;
    if (!session.moved && Math.abs(dx) < 3) return;
    session.moved = true;
    const raw = Math.round(dx / session.scale);
    const ui = timelineUiStore.getSnapshot();
    const excludeIds = new Set(session.items.flatMap((item) => item.kind === 'property-key'
      ? [`key:${item.layerId}:${item.property}:${item.timeMs}`]
      : []));
    for (const clip of session.clips) {
      const prefix = clip.kind === 'character-action' ? 'event' : clip.kind === 'dialogue' ? 'dialogue' : 'audio';
      excludeIds.add(`${prefix}:${clip.clipId}:start`);
      excludeIds.add(`${prefix}:${clip.clipId}:end`);
      if (clip.kind === 'dialogue') {
        const bound = session.shot.dialogues.find((dialogue) => dialogue.id === clip.clipId)?.audioClipId;
        if (bound) {
          excludeIds.add(`audio:${bound}:start`);
          excludeIds.add(`audio:${bound}:end`);
        }
      }
    }
    const snap = raw && ui.snapEnabled && !event.altKey
      ? resolveTimelineSnap({
        targetTimeMs: session.anchorMs + raw, pixelsPerMs: session.scale, durationMs: session.shot.durationMs,
        candidates: collectShotSnapCandidates({ shot: session.shot, playheadMs: ui.currentTimeMs, includeTicks: false, excludeIds }),
      })
      : null;
    const requested = snap ? snap.snappedTimeMs - session.anchorMs : raw;
    try {
      const plan = session.mixed
        ? planMixedTimelineShift(session.snapshot.project, session.shot.id, session.items, requested)
        : planClipGroupMove(session.snapshot.project, { shotId: session.shot.id, clips: session.clips, requestedDeltaMs: requested });
      session.delta = plan.changed ? requested : null;
      setPreview(plan.changed ? { boxes: session.boxes, offset: plan.effectiveDeltaMs * session.scale, deltaMs: plan.effectiveDeltaMs } : null);
      timelineUiStore.setSnapGuideTimeMs(plan.changed && snap && plan.effectiveDeltaMs === requested ? snap.guideTimeMs : null);
      setError('');
    } catch (cause) {
      session.delta = null;
      setPreview(null);
      timelineUiStore.setSnapGuideTimeMs(null);
      setError(cause instanceof Error ? cause.message : '无法移动所选对象。');
    }
  }

  function onPointerEndCapture(event: PointerEvent<HTMLDivElement>) {
    const session = active.current;
    if (!session || event.pointerId !== session.pointerId) return;
    event.stopPropagation();
    clear();
    if (event.type !== 'pointerup' || disabled ||
        selectionStore.getSelectedTimeItems() !== session.originalSelection ||
        editorProjectStore.getSnapshot() !== session.snapshot ||
        editorProjectStore.getProjectInstanceId() !== session.instanceId ||
        shotStore.getCurrentShotId() !== session.shot.id) return;
    try {
      if (!session.moved) {
        const anchor = session.anchor;
        session.focusElement.focus({ preventScroll: true });
        if (anchor.kind === 'property-key') {
          timelineUiStore.setFocusedTrackLayerId(anchor.layerId);
        } else if (anchor.kind === 'clip') {
          if (anchor.clipKind === 'character-action' && anchor.layerId) {
            selectionStore.select(anchor.layerId);
            selectionStore.selectCharacterNode(null);
            selectionStore.selectCharacterAction(anchor.clipId);
            timelineUiStore.seek(session.anchorMs, session.shot.durationMs);
            openInspector?.();
          } else if (anchor.clipKind === 'bgm' || anchor.clipKind === 'sfx') {
            audioClipSelectionStore.select(anchor.clipId);
          } else {
            const dialogue = session.shot.dialogues.find((entry) => anchor.clipKind === 'dialogue'
              ? entry.id === anchor.clipId : entry.audioClipId === anchor.clipId);
            if (dialogue) dialogueSelectionStore.select(dialogue.id);
          }
        }
        return;
      }
      if (session.delta === null) return;
      if (!session.mixed) {
        commitClipGroupMove(session.snapshot, session.instanceId, session.shot.id, session.clips, session.delta);
        return;
      }
      const plan = applyMixedTimelineShift(session.items, session.delta, {
        expectedSession: { snapshot: session.snapshot, instanceId: session.instanceId, shotId: session.shot.id },
      });
      if (!plan.changed) return;
      const remapped = new Map(plan.discreteKeyPlan?.moves.map(({ key, toTimeMs }) => [
        timelineTimeSelectionKey({ kind: 'property-key', ...key }),
        { kind: 'property-key' as const, ...key, timeMs: toTimeMs },
      ]));
      selectionStore.selectTimeItems(session.originalSelection.map((item) => remapped.get(timelineTimeSelectionKey(item)) ?? item));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法移动所选对象。');
    }
  }

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (consumeClick.current && event.detail !== 0) {
      consumeClick.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (disabled || event.detail !== 0 || !(event.target instanceof Element) ||
        event.target.closest(separateControl)) return;
    const target = event.target.closest(hitSelector);
    const ref = timelineTimeHits(event.currentTarget, keys).find((hit) => hit.element === target)?.refs[0];
    if (ref?.kind !== 'clip') return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      const previous = selectionStore.getSelectedTimeItems();
      selectionStore.toggleTimeItem(ref);
      if (shot) mirrorDialogueOnlySelection(shot, previous);
      event.stopPropagation();
    } else selectionStore.selectTimeItems([ref]);
  }

  return { preview, error, onPointerDownCapture, onPointerMoveCapture, onPointerEndCapture, onClickCapture };
}
