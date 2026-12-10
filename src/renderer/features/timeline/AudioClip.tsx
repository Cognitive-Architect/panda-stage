import { useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AudioClip as AudioClipModel, Dialogue } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { dialogueStore } from '../../stores/dialogueStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import {
  commitAudioTrimGesture,
  getAudioTrimPreviewEnd,
  type AudioTrimGestureIdentity,
} from './audioTrimGesture';
import { formatTimecode, timeToPx } from './timeGeometry';
import { useClipPointerSession } from './useClipPointerSession';

interface DragState {
  identity: AudioTrimGestureIdentity;
  originClientX: number;
  originEndMs: number;
  draftEndMs: number;
}

export interface AudioClipProps {
  clip: AudioClipModel;
  dialogue: Dialogue | null;
  displayName: string;
  maximumEndMs: number | null;
  pixelsPerMs: number;
  projectRoot: string;
  selected: boolean;
  shotId: string;
  waveform?: ReactNode;
  suspended?: boolean;
}

export function AudioClip({
  clip,
  dialogue,
  displayName,
  maximumEndMs,
  pixelsPerMs,
  projectRoot,
  selected,
  shotId,
  waveform,
  suspended = false,
}: AudioClipProps): React.JSX.Element {
  const groupSelected = useSyncExternalStore(selectionStore.subscribe, () => selectionStore.isTimeItemSelected({ kind: 'clip', clipKind: 'dialogue-audio', clipId: clip.id }));
  const [previewEndMs, setPreviewEndMs] = useState<number | null>(null);
  const gesture = useClipPointerSession<DragState>(
    JSON.stringify([projectRoot, shotId, clip.id, selected && maximumEndMs !== null ? dialogue?.id : null]),
    setPreviewEndMs,
    suspended,
  );
  const [error, setError] = useState<string | null>(null);
  const displayedEndMs = previewEndMs ?? clip.endMs;

  const currentContext = () => {
    const snapshot = editorProjectStore.getSnapshot();
    const currentShotId = shotStore.getCurrentShotId();
    const currentShot = snapshot?.project.shots.find(
      (candidate) => candidate.id === currentShotId,
    );
    const currentDialogue = currentShot?.dialogues.find(
      (candidate) => candidate.id === dialogue?.id,
    );
    return {
      projectRoot: snapshot?.projectRoot ?? null,
      shotId: currentShotId,
      selectedDialogueId: dialogueSelectionStore.getSelectedDialogueId(),
      dialogueAudioClipId: currentDialogue?.audioClipId ?? null,
    };
  };

  return (
    <div
      aria-label={`音频：${displayName}`}
      className={`timeline-audio-clip${selected ? ' selected' : ''}`}
      data-group-selected={groupSelected}
      data-timeline-clip-id={clip.id} data-timeline-clip-kind="dialogue-audio" data-start-ms={clip.startMs}
      data-audio-clip-id={clip.id}
      data-end-ms={displayedEndMs}
      data-selected={String(selected)}
      data-trimming={String(previewEndMs !== null)}
      data-testid="timeline-audio-clip"
      onClick={(event) => {
        event.stopPropagation();
        if (dialogue) dialogueSelectionStore.select(dialogue.id);
      }}
      onPointerDown={(event) => event.stopPropagation()}
      role={dialogue || groupSelected ? 'button' : undefined}
      aria-pressed={dialogue || groupSelected ? selected || groupSelected : undefined}
      style={{
        left: `${timeToPx(clip.startMs, pixelsPerMs)}px`,
        width: `${Math.max(
          8,
          timeToPx(displayedEndMs - clip.startMs, pixelsPerMs),
        )}px`,
      }}
      tabIndex={dialogue ? 0 : undefined}
    >
      {waveform}
      <span className="timeline-audio-clip-label">{displayName}</span>
      {selected && dialogue && maximumEndMs !== null ? (
        <span
          aria-label="调整配音结束时间"
          aria-valuemax={maximumEndMs}
          aria-valuemin={clip.startMs + 1}
          aria-valuenow={displayedEndMs}
          className="timeline-audio-trim-handle"
          data-testid="timeline-audio-trim-handle-end"
          title="拖动右端调整配音时长"
          onClick={(event) => event.stopPropagation()}
          onLostPointerCapture={gesture.lostCapture}
          onPointerCancel={(event) => {
            event.preventDefault();
            event.stopPropagation();
            gesture.finish(event);
          }}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.button !== 0 || suspended || gesture.isActive()) return;
            dialogueSelectionStore.select(dialogue.id);
            gesture.start(event, event.currentTarget, {
              identity: {
                projectRoot,
                shotId,
                dialogueId: dialogue.id,
                clipId: clip.id,
              },
              originClientX: event.clientX,
              originEndMs: clip.endMs,
              draftEndMs: clip.endMs,
            });
            setPreviewEndMs(clip.endMs);
            setError(null);
          }}
          onPointerMove={(event) => {
            const drag = gesture.draftFor(event);
            if (!drag) return;
            event.stopPropagation();
            drag.draftEndMs = getAudioTrimPreviewEnd(
              drag.originEndMs,
              event.clientX - drag.originClientX,
              pixelsPerMs,
              clip.startMs + 1,
              maximumEndMs,
            );
            setPreviewEndMs(drag.draftEndMs);
          }}
          onPointerUp={(event) => {
            const drag = gesture.finish(event);
            if (!drag) return;
            event.preventDefault();
            event.stopPropagation();
            if (drag.draftEndMs === drag.originEndMs) return;
            try {
              commitAudioTrimGesture(
                drag.identity,
                currentContext(),
                'pointerup',
                () =>
                  dialogueStore.resizeBoundAudioEnd(
                    dialogue.id,
                    drag.draftEndMs,
                  ),
              );
              setError(null);
            } catch (nextError) {
              setError(
                nextError instanceof Error
                  ? nextError.message
                  : '配音时长调整失败。',
              );
            }
          }}
          role="slider"
          tabIndex={0}
        >
          <span aria-hidden="true" className="timeline-audio-trim-grip">
            <i />
            <i />
          </span>
        </span>
      ) : null}
      {selected && dialogue ? (
        <output
          aria-live="off"
          className="timeline-audio-duration"
          data-testid="timeline-audio-duration"
        >
          {formatTimecode(displayedEndMs - clip.startMs)}
        </output>
      ) : null}
      {error ? <span className="timeline-audio-clip-error" role="alert">{error}</span> : null}
    </div>
  );
}
