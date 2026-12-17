import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { CharacterActionEvent, Layer, Shot } from '../../../domain';
import { characterActionAuthoringStore } from '../../stores/characterActionAuthoringStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { OVERRIDE_DRAG_THRESHOLD_PX, previewBoundedRangeDrag, type CameraOverrideDraftRange } from './cameraOverrideGesture';
import { frameDurationMs, timeToPx } from './timeGeometry';
import { timelineUiStore } from './timelineUiStore';

type ActionDrag = {
  event: CharacterActionEvent;
  element: HTMLButtonElement;
  pointerId: number;
  startTrackX: number;
  mode: 'move' | 'resize-end';
  instance: number | null;
  snapshot: EditorProjectSnapshot;
  pixelsPerMs: number;
  range: CameraOverrideDraftRange | null;
  cancelOnBlur: () => void;
};

export function CharacterActionLane({ layer, shot, snapshot, events, selectedActionId, pixelsPerMs,
  disabled, selectLayer, openInspector }: {
  layer: Layer;
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  events: readonly CharacterActionEvent[];
  selectedActionId: string | null;
  pixelsPerMs: number;
  disabled: boolean;
  selectLayer: () => void;
  openInspector?: () => void;
}): React.JSX.Element {
  const track = useRef<HTMLDivElement>(null);
  const timeItems = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedTimeItems);
  const drag = useRef<ActionDrag | null>(null);
  const [draft, setDraft] = useState<{ id: string; range: CameraOverrideDraftRange } | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const actions = snapshot.project.characters.find(character => character.id === characterId)?.actions;

  const isLayered = (event: CharacterActionEvent) => actions?.some(action => action.id === event.actionId && 'kind' in action);
  const rows = new Map<string, number>();
  const rowEnds: number[] = [];
  for (const event of [...events].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id))) {
    const free = rowEnds.findIndex(end => end <= event.startMs);
    const row = free < 0 ? rowEnds.length : free;
    rows.set(event.id, row);
    rowEnds[row] = event.endMs;
  }

  const finish = (commit: boolean) => {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    window.removeEventListener('blur', active.cancelOnBlur);
    setDraft(null);
    if (active.element.hasPointerCapture(active.pointerId)) active.element.releasePointerCapture(active.pointerId);
    if (!commit || !active.range || disabled || editorProjectStore.getSnapshot() !== active.snapshot ||
      editorProjectStore.getProjectInstanceId() !== active.instance || shotStore.getCurrentShotId() !== shot.id ||
      selectionStore.getSelectedCharacterActionId() !== active.event.id) return;
    applyRange(active.event, active.range);
  };

  useLayoutEffect(() => {
    if (drag.current && disabled) finish(false);
    return () => finish(false);
  }, [snapshot, shot.id, instance, disabled, pixelsPerMs]);

  function activate(event: CharacterActionEvent, seek: boolean, reveal = true) {
    if (editorProjectStore.getSnapshot() !== snapshot || shotStore.getCurrentShotId() !== shot.id || disabled) return;
    selectLayer();
    if (selectionStore.getSelectedCharacterNodeId() && selectionStore.getSelectedCharacterNodeId() !== 'root') {
      selectionStore.selectCharacterNode(null);
    }
    selectionStore.selectCharacterAction(event.id);
    if (seek) timelineUiStore.seek(event.startMs, shot.durationMs);
    if (reveal) openInspector?.();
  }

  function applyRange(event: CharacterActionEvent, range: CameraOverrideDraftRange) {
    if (range.startMs === event.startMs && range.endMs === event.endMs) return;
    const result = characterActionAuthoringStore.upsert(event.actionId, range.startMs, range.endMs, event.id);
    setError(result.ok ? '' : result.error ?? '无法修改动作段。');
  }

  function preview(event: CharacterActionEvent, mode: ActionDrag['mode'], deltaPx: number, scale: number) {
    return previewBoundedRangeDrag({
      override: event, overrides: isLayered(event) ? events.filter(other => !isLayered(other)) : events, mode, deltaPx, pixelsPerMs: scale, durationMs: shot.durationMs,
    });
  }

  function begin(event: PointerEvent<HTMLButtonElement>, action: CharacterActionEvent) {
    event.stopPropagation();
    if (disabled || layer.locked || !event.isPrimary || event.button !== 0 || !track.current || drag.current || pixelsPerMs <= 0) return;
    const mode = event.target instanceof Element && event.target.closest('[data-action-trim]') ? 'resize-end' : 'move';
    const element = event.currentTarget;
    element.focus({ preventScroll: true });
    element.setPointerCapture(event.pointerId);
    activate(action, false, false);
    const cancelOnBlur = () => finish(false);
    window.addEventListener('blur', cancelOnBlur);
    drag.current = { event: action, mode, element, pointerId: event.pointerId,
      startTrackX: event.clientX - track.current.getBoundingClientRect().left, instance, snapshot, pixelsPerMs, range: null, cancelOnBlur };
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointerId || !track.current) return;
    const delta = event.clientX - track.current.getBoundingClientRect().left - active.startTrackX;
    if (!active.range && Math.abs(delta) < OVERRIDE_DRAG_THRESHOLD_PX) return;
    const range = delta === 0 ? active.event : preview(active.event, active.mode, delta, active.pixelsPerMs);
    active.range = range;
    setDraft({ id: active.event.id, range });
  }

  return <div ref={track} className="timeline-action-strip">
    {events.map(event => {
      const range = draft?.id === event.id ? draft.range : event;
      const groupSelected = timeItems.some((item) => item.kind === 'clip' && item.clipKind === 'character-action' && item.clipId === event.id);
      const title = event.name ?? actions?.find(action => action.id === event.actionId)?.name ?? '动作';
      const remove = () => {
        if (layer.locked || disabled) return;
        activate(event, false);
        if (selectionStore.getSelectedCharacterActionId() !== event.id) return;
        const result = characterActionAuthoringStore.delete(event.id);
        setError(result.ok ? '' : result.error ?? '无法删除动作段。');
      };
      return <div key={event.id} className="timeline-character-action" data-testid="timeline-character-action"
        data-timeline-clip-id={event.id} data-timeline-clip-kind="character-action" data-timeline-clip-layer={layer.id}
        data-group-selected={groupSelected}
        data-action-id={event.id} data-start-ms={range.startMs} data-end-ms={range.endMs}
        data-selected={selectedActionId === event.id} data-draft={draft?.id === event.id || undefined}
        style={{ left: timeToPx(range.startMs, pixelsPerMs), width: Math.max(12, timeToPx(range.endMs - range.startMs, pixelsPerMs)),
          ...(rowEnds.length > 1 ? {
            top: `${(rows.get(event.id) ?? 0) * 100 / rowEnds.length}%`,
            bottom: `${(rowEnds.length - (rows.get(event.id) ?? 0) - 1) * 100 / rowEnds.length}%`,
          } : {}) }}>
        <button type="button" aria-label={title} title={title} aria-pressed={selectedActionId === event.id || groupSelected} disabled={disabled}
          onPointerDown={pointer => begin(pointer, event)} onPointerMove={move}
          onPointerUp={pointer => {
            if (drag.current?.pointerId !== pointer.pointerId) return;
            const moved = Boolean(drag.current.range);
            finish(moved);
            if (!moved) activate(event, true);
            else openInspector?.();
          }}
          onLostPointerCapture={() => finish(false)} onPointerCancel={() => finish(false)}
          onBlur={() => finish(false)}
          onClick={click => { if (click.detail === 0 || layer.locked) activate(event, true); }}
          onContextMenu={click => {
            click.preventDefault();
            click.stopPropagation();
            activate(event, false);
            setMenu(event.id);
          }}
          onKeyDown={key => {
            if (key.key === 'Escape' && drag.current) {
              key.preventDefault();
              key.stopPropagation();
              finish(false);
            } else if (key.key === 'Delete' || key.key === 'Backspace') {
              key.preventDefault();
              key.stopPropagation();
              remove();
            } else if ((key.key === 'ArrowLeft' || key.key === 'ArrowRight') && !layer.locked && !disabled) {
              key.preventDefault();
              key.stopPropagation();
              activate(event, false);
              if (selectionStore.getSelectedCharacterActionId() === event.id) {
                const direction = key.key === 'ArrowRight' ? 1 : -1;
                applyRange(event, preview(event, key.shiftKey ? 'resize-end' : 'move', direction * frameDurationMs() * pixelsPerMs, pixelsPerMs));
              }
            }
          }}>
          <span>{title}</span>
          {!layer.locked && <i data-action-trim aria-hidden="true" />}
        </button>
        <Menu.Root open={menu === event.id} onOpenChange={open => setMenu(open ? event.id : null)}>
          <Menu.Trigger asChild><button className="timeline-action-menu" type="button" aria-label={'动作操作 ' + title}
            disabled={disabled} onPointerDown={key => key.stopPropagation()}><MoreHorizontal size={12} aria-hidden="true" /></button></Menu.Trigger>
          <Menu.Portal><Menu.Content className="workbench-menu" align="end">
            <Menu.Item onSelect={() => activate(event, true)}>查看动作属性</Menu.Item>
            <Menu.Item disabled={layer.locked} onSelect={remove}>删除动作段</Menu.Item>
          </Menu.Content></Menu.Portal>
        </Menu.Root>
      </div>;
    })}
    {error && <span role="alert" className="timeline-action-error">{error}</span>}
  </div>;
}
