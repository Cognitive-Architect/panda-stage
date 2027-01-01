import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Dialogue } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { dialogueStore } from '../../stores/dialogueStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import {
  commitDialogueGesture,
  hasDialogueGestureMoved,
  isolateDialoguePointerEvent,
  shouldClearDialogueSelectionOnClick,
  type DialogueGestureIdentity,
  type DialogueGestureKind,
} from './dialogueGesture';
import {
  clampTime,
  frameDurationMs,
  snapToFrame,
  timeToPx,
} from './timeGeometry';
import { ASSET_DRAG_MIME, isCurrentAssetBrowserDrop, parseAssetDropPayload } from '../assets/AssetDropPayload';
import { useClipPointerSession } from './useClipPointerSession';

interface DragState {
  kind: DialogueGestureKind;
  identity: DialogueGestureIdentity;
  wasSelected: boolean;
  didMove: boolean;
  originClientX: number;
  originStartMs: number;
  originEndMs: number;
  draftStartMs: number;
  draftEndMs: number;
}

type DialoguePointerDraft = DragState | { kind: 'untimed'; wasSelected: boolean };

export interface DialogueClipProps {
  dialogue: Dialogue;
  characterName: string;
  durationMs: number;
  pixelsPerMs: number;
  projectRoot: string;
  shotId: string;
  selected: boolean;
  laneRow?: number;
  suspended?: boolean;
}

function roundedTime(value: number): number {
  return snapToFrame(Math.round(value));
}

function roundedDelta(value: number): number {
  return Math.round(
    Math.round(value / frameDurationMs()) * frameDurationMs(),
  );
}

export function DialogueClip({
  dialogue,
  characterName,
  durationMs,
  pixelsPerMs,
  projectRoot,
  shotId,
  selected,
  laneRow = 0,
  suspended = false,
}: DialogueClipProps): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const groupSelected = useSyncExternalStore(selectionStore.subscribe, () => selectionStore.isTimeItemSelected({ kind: 'clip', clipKind: 'dialogue', clipId: dialogue.id }));
  const [preview, setPreview] = useState<{ startMs: number; endMs: number } | null>(null);
  const gesture = useClipPointerSession<DialoguePointerDraft>(
    JSON.stringify([projectRoot, shotId, dialogue.id]), setPreview, suspended,
  );
  const [error, setError] = useState<string | null>(null);
  const suspendedRef = useRef(suspended);
  useLayoutEffect(() => { suspendedRef.current = suspended; }, [suspended]);
  const timed = dialogue.endMs > dialogue.startMs;
  const displayedStartMs = preview?.startMs ?? dialogue.startMs;
  const displayedEndMs = preview?.endMs ?? dialogue.endMs;
  const rawLeft = timeToPx(displayedStartMs, pixelsPerMs);
  const left = timed
    ? rawLeft
    : Math.min(
        rawLeft,
        Math.max(0, timeToPx(durationMs, pixelsPerMs) - 18),
      );
  const width = timed
    ? Math.max(
        10,
        timeToPx(displayedEndMs - displayedStartMs, pixelsPerMs),
      )
    : 18;

  useLayoutEffect(() => {
    if (!selected) gesture.finish();
  }, [selected]);

  const updatePreview = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const drag = gesture.draftFor(event);
    if (!drag || drag.kind === 'untimed') return;
    event.stopPropagation();
    const deltaMs = roundedDelta(
      (event.clientX - drag.originClientX) /
        Math.max(pixelsPerMs, 0.0001),
    );
    if (hasDialogueGestureMoved(drag.originClientX, event.clientX)) {
      drag.didMove = true;
    }
    let next: { startMs: number; endMs: number };
    if (drag.kind === 'move') {
      const duration = drag.originEndMs - drag.originStartMs;
      const startMs = clampTime(
        roundedTime(drag.originStartMs + deltaMs),
        Math.max(0, durationMs - duration),
      );
      next = { startMs, endMs: startMs + duration };
    } else if (drag.kind === 'start') {
      const startMs = Math.min(
        roundedTime(drag.originStartMs + deltaMs),
        drag.originEndMs - 1,
      );
      next = {
        startMs: clampTime(startMs, Math.max(0, drag.originEndMs - 1)),
        endMs: drag.originEndMs,
      };
    } else {
      const endMs = Math.max(
        roundedTime(drag.originEndMs + deltaMs),
        drag.originStartMs + 1,
      );
      next = {
        startMs: drag.originStartMs,
        endMs: clampTime(endMs, durationMs),
      };
    }
    drag.draftStartMs = next.startMs;
    drag.draftEndMs = next.endMs;
    setPreview(next);
  };

  const beginDrag = (
    event: React.PointerEvent<HTMLElement>,
    kind: DialogueGestureKind,
  ): void => {
    isolateDialoguePointerEvent(event);
    if (event.button !== 0 || suspended || gesture.isActive()) return;
    if (kind === 'move' && (event.ctrlKey || event.metaKey || event.shiftKey)) {
      if (event.shiftKey) {
        dialogueSelectionStore.selectRange(dialogue.id);
      } else {
        dialogueSelectionStore.toggleInSelection(dialogue.id);
      }
      return;
    }
    const wasSelected = selected;
    dialogueSelectionStore.select(dialogue.id);
    if (!timed) {
      gesture.start(event, null, { kind: 'untimed', wasSelected });
      return;
    }
    gesture.start(event, rootRef.current, {
      kind,
      identity: { projectRoot, shotId, dialogueId: dialogue.id },
      wasSelected,
      didMove: false,
      originClientX: event.clientX,
      originStartMs: dialogue.startMs,
      originEndMs: dialogue.endMs,
      draftStartMs: dialogue.startMs,
      draftEndMs: dialogue.endMs,
    });
    setError(null);
  };

  const currentGestureContext = () => {
    const snapshot = editorProjectStore.getSnapshot();
    const currentShotId = shotStore.getCurrentShotId();
    const currentShot = snapshot?.project.shots.find(
      (candidate) => candidate.id === currentShotId,
    );
    return {
      projectRoot: snapshot?.projectRoot ?? null,
      shotId: currentShotId,
      selectedDialogueId:
        dialogueSelectionStore.getSelectedDialogueId(),
      dialogueIds:
        currentShot?.dialogues.map((candidate) => candidate.id) ?? [],
    };
  };

  const finishDrag = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const drag = gesture.finish(event);
    if (!drag) return;
    isolateDialoguePointerEvent(event);
    if (drag.kind === 'untimed' || !drag.didMove) {
      if (dialogueSelectionStore.getSelectedDialogueId() === dialogue.id &&
        shouldClearDialogueSelectionOnClick(drag.wasSelected, false)) {
        dialogueSelectionStore.clear();
      }
      return;
    }
    try {
      const committed = commitDialogueGesture(
        drag.identity,
        currentGestureContext(),
        'pointerup',
        () => {
          if (drag.kind === 'move') {
            dialogueStore.move(
              dialogue.id,
              drag.draftStartMs - drag.originStartMs,
            );
          } else {
            dialogueStore.resize(
              dialogue.id,
              drag.kind,
              drag.kind === 'start'
                ? drag.draftStartMs
                : drag.draftEndMs,
            );
          }
        },
      );
      if (committed) setError(null);
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : '对白时间段无效。',
      );
    }
  };

  const cancelDrag = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    if (!gesture.draftFor(event)) return;
    isolateDialoguePointerEvent(event);
    gesture.finish(event);
  };

  return (
    <div
      aria-label={
        timed
          ? `${characterName}：${dialogue.text}`
          : `${characterName}：未定时对白，位于 ${dialogue.startMs}ms`
      }
      className={`dialogue-clip ${timed ? 'timed' : 'untimed'}${
        selected ? ' selected' : ''
      }`}
      data-group-selected={groupSelected}
      data-timeline-clip-id={dialogue.id} data-timeline-clip-kind="dialogue"
      data-dialogue-id={dialogue.id}
      data-end-ms={displayedEndMs}
      data-selected={String(selected)}
      data-start-ms={displayedStartMs}
      data-timed={String(timed)}
      data-testid="dialogue-clip"
      ref={rootRef}
      onDragOver={(event) => {
        if (timed && !suspended && event.dataTransfer.types.includes(ASSET_DRAG_MIME)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={async (event) => {
        if (!timed || suspended || !event.dataTransfer.types.includes(ASSET_DRAG_MIME)) return;
        event.preventDefault();
        event.stopPropagation();
        try {
          const snapshot = editorProjectStore.getSnapshot();
          const instanceId = editorProjectStore.getProjectInstanceId();
          if (!snapshot || instanceId === null || snapshot.projectRoot !== projectRoot ||
            shotStore.getCurrentShotId() !== shotId ||
            !isCurrentAssetBrowserDrop(event.dataTransfer, {
              shotId, projectId: snapshot.project.id, projectInstanceId: instanceId,
              projectRevision: snapshot.revision,
            })) throw new Error('素材拖放已过期，请重新拖入。');
          const payload = parseAssetDropPayload(event.dataTransfer.getData(ASSET_DRAG_MIME));
          if (payload.type !== 'audio') throw new Error('请拖入音频素材。');
          const target = event.currentTarget;
          const pending = dialogueStore.bindAudio(dialogue.id, payload.assetId,
            () => target.isConnected && !suspendedRef.current && !target.closest('[inert], [hidden]'));
          if (pending) await pending;
          setError(null);
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : '无法绑定此配音。');
        }
      }}
      onClick={(event) => {
        event.stopPropagation();
        // Pointer selection has already run at down/up, including a cancelled drag's trailing click.
        if (event.detail !== 0) return;
        if (event.shiftKey) {
          dialogueSelectionStore.selectRange(dialogue.id);
        } else if (event.ctrlKey || event.metaKey) {
          dialogueSelectionStore.toggleInSelection(dialogue.id);
        } else {
          dialogueSelectionStore.toggle(dialogue.id);
        }
      }}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={gesture.lostCapture}
      onPointerDown={(event) => beginDrag(event, 'move')}
      onPointerLeave={(event) => {
        if (gesture.draftFor(event)?.kind === 'untimed') gesture.finish(event);
      }}
      onPointerMove={updatePreview}
      onPointerUp={finishDrag}
      role="button"
      aria-pressed={selected || groupSelected}
      style={{ left: `${left}px`, width: `${width}px`, ...(laneRow > 0 ? { top: `${laneRow * 34 + 2}px`, bottom: 'auto' } : {}) }}
      tabIndex={0}
    >
      {timed ? (
        <span
          aria-hidden="true"
          className="dialogue-clip-handle dialogue-clip-handle-start"
          data-testid="dialogue-clip-handle-start"
          onPointerDown={(event) => beginDrag(event, 'start')}
        />
      ) : null}
      <span className="dialogue-clip-label">
        <strong>{characterName}</strong>
        <span>{timed ? dialogue.text : '未定时'}</span>
      </span>
      {timed ? (
        <span
          aria-hidden="true"
          className="dialogue-clip-handle dialogue-clip-handle-end"
          data-testid="dialogue-clip-handle-end"
          onPointerDown={(event) => beginDrag(event, 'end')}
        />
      ) : null}
      {error ? (
        <span className="dialogue-clip-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
