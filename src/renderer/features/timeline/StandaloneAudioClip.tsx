import { ImpactTrimConflict } from '../../../domain/services/AudioClipService';
import { useImpactTrim } from '../timeline/useImpactTrim';
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import type { AudioClip, Project } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { isImeComposingEvent } from '../../ui/keyboard';
import {
  canCommitStandaloneAudioGesture,
  standaloneAudioPreview,
  type StandaloneAudioGestureIdentity,
  type StandaloneAudioGestureKind,
} from './standaloneAudioGesture';
import { timeToPx } from './timeGeometry';
import { collectShotSnapCandidates, resolveTimelineSnap } from './timelineSnapping';
import { timelineUiStore } from './timelineUiStore';
import { useClipPointerSession } from './useClipPointerSession';

interface Drag {
  kind: StandaloneAudioGestureKind;
  identity: StandaloneAudioGestureIdentity;
  project: Project;
  originX: number;
  scale: number;
  origin: AudioClip;
  draft: AudioClip;
  conflict?: ImpactTrimConflict;
}

export function StandaloneAudioClip({
  clip,
  displayName,
  shotId,
  pixelsPerMs,
  selected,
  waveform,
  suspended = false,
  onOpenInspector,
}: {
  clip: AudioClip;
  displayName: string;
  shotId: string;
  pixelsPerMs: number;
  selected: boolean;
  waveform?: ReactNode;
  suspended?: boolean;
  onOpenInspector?: () => void;
}): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const groupSelected = useSyncExternalStore(selectionStore.subscribe, () => (clip.role === 'sfx' || clip.role === 'bgm') && selectionStore.isTimeItemSelected({ kind: 'clip', clipKind: clip.role, clipId: clip.id }));
  const [preview, setPreview] = useState<AudioClip | null>(null);
  // A preview redraw is not the end of the gesture. The session's cleanup
  // listens to this callback, so keep it stable across draft updates.
  const clearPreview = useCallback(() => {
    setPreview(null);
    timelineUiStore.setSnapGuideTimeMs(null);
  }, []);
  const gesture = useClipPointerSession<Drag>(
    JSON.stringify([shotId, clip.id, pixelsPerMs]),
    clearPreview,
    suspended,
  );
  const [error, setError] = useState<string | null>(null);
  const { resolveTrim, confirmDialog } = useImpactTrim(shotId, clip, setError);
  const selectedTimeItems = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedTimeItems,
  );
  const isMultiSelected = selectedTimeItems.some(
    (item) => item.kind === 'clip' && item.clipId === clip.id,
  );
  const isSelected = selected || isMultiSelected;
  const shown = preview ?? clip;
  useLayoutEffect(() => {
    if (!selected) gesture.finish();
  }, [selected]);

  const attempt = (action: () => void, drag?: Drag): void => {
    try {
      action();
      setError(null);
    } catch (reason) {
      if (reason instanceof ImpactTrimConflict) {
        if (drag) { drag.conflict = reason; setPreview(null); }
        else void resolveTrim(reason);
        return;
      }
      setError(reason instanceof Error ? reason.message : '音频片段调整失败。');
    }
  };

  const begin = (event: React.PointerEvent<HTMLElement>, kind: StandaloneAudioGestureKind): void => {
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0 || pixelsPerMs <= 0 || suspended || gesture.isActive()) return;
    if (event.ctrlKey || event.metaKey) {
      if (clip.role === 'bgm' || clip.role === 'sfx') {
        selectionStore.toggleTimeItem({ kind: 'clip', clipKind: clip.role, clipId: clip.id });
      }
      return;
    }
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) return;
    audioClipSelectionStore.select(clip.id);
    if (clip.role === 'bgm' || clip.role === 'sfx') {
      const item = { kind: 'clip' as const, clipKind: clip.role, clipId: clip.id };
      if (!selectionStore.isTimeItemSelected(item)) selectionStore.selectTimeItems([item]);
    }
    root.current?.focus({ preventScroll: true });
    gesture.start(event, root.current, {
      kind,
      project: snapshot.project,
      identity: {
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        revision: snapshot.revision,
        shotId,
        clipId: clip.id,
      },
      originX: event.clientX,
      scale: pixelsPerMs,
      origin: clip,
      draft: clip,
    });
    setPreview(clip);
    setError(null);
  };

  const handleKey = (event: React.KeyboardEvent<HTMLElement>, kind: StandaloneAudioGestureKind): void => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    audioClipSelectionStore.select(clip.id);
    const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1000 : 100);
    attempt(() => {
      if (kind === 'move') audioClipStore.move(clip.id, clip.startMs + delta);
      else if (kind === 'start') audioClipStore.trimStart(clip.id, clip.startMs + delta);
      else audioClipStore.trimEnd(clip.id, clip.endMs + delta);
    });
  };

  const currentTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
  const canSplitAtPlayhead =
    !suspended &&
    (clip.role === 'bgm' || clip.role === 'sfx') &&
    currentTimeMs > clip.startMs &&
    currentTimeMs < clip.endMs;

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          ref={root}
          role="button"
          tabIndex={0}
          aria-label={`${clip.role === 'bgm' ? 'BGM' : '音效'}：${displayName}`}
          aria-pressed={isSelected || groupSelected}
          className={`timeline-audio-clip standalone-audio-clip${isSelected ? ' selected' : ''}`}
          data-testid="standalone-audio-clip"
          data-group-selected={groupSelected}
          data-timeline-clip-id={clip.id} data-timeline-clip-kind={clip.role}
          data-audio-clip-id={clip.id}
          data-role={clip.role}
          data-start-ms={shown.startMs}
          data-end-ms={shown.endMs}
          data-offset-ms={shown.offsetMs}
          data-selected={String(isSelected)}
          style={{
            left: timeToPx(shown.startMs, pixelsPerMs),
            width: Math.max(24, timeToPx(shown.endMs - shown.startMs, pixelsPerMs)),
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (event.ctrlKey || event.metaKey) return;
            if (event.detail === 0 || pixelsPerMs <= 0) {
              audioClipSelectionStore.select(clip.id);
              if (clip.role === 'bgm' || clip.role === 'sfx') {
                selectionStore.selectTimeItems([{ kind: 'clip', clipKind: clip.role, clipId: clip.id }]);
              }
            }
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
            audioClipSelectionStore.select(clip.id);
            onOpenInspector?.();
          }}
          onPointerDown={(event) => begin(event, 'move')}
          onPointerMove={(event) => {
            const drag = gesture.draftFor(event);
            if (!drag) return;
            event.stopPropagation();
            attempt(() => {
              drag.conflict = undefined;
              let draft = standaloneAudioPreview(
                drag.project,
                shotId,
                drag.origin,
                drag.kind,
                event.clientX - drag.originX,
                drag.scale,
              );
              const shot = drag.project.shots.find((s) => s.id === shotId);
              const uiState = timelineUiStore.getSnapshot();
              if (shot && uiState.snapEnabled && !event.altKey) {
                const excludeIds = new Set([`audio:${clip.id}:start`, `audio:${clip.id}:end`]);
                const candidates = collectShotSnapCandidates({
                  shot,
                  playheadMs: uiState.currentTimeMs,
                  includePlayhead: true,
                  includeKeys: true,
                  includeClipEdges: true,
                  includeTicks: false,
                  excludeIds,
                });
                const probeTime = drag.kind === 'end' ? draft.endMs : draft.startMs;
                const snapHit = resolveTimelineSnap({
                  targetTimeMs: probeTime,
                  pixelsPerMs: drag.scale,
                  durationMs: shot.durationMs,
                  candidates,
                  excludeIds,
                });
                if (snapHit) {
                  const snappedDeltaPx =
                    (snapHit.snappedTimeMs - (drag.kind === 'end' ? drag.origin.endMs : drag.origin.startMs)) *
                    drag.scale;
                  draft = standaloneAudioPreview(
                    drag.project,
                    shotId,
                    drag.origin,
                    drag.kind,
                    snappedDeltaPx,
                    drag.scale,
                  );
                  timelineUiStore.setSnapGuideTimeMs(snapHit.guideTimeMs);
                } else {
                  timelineUiStore.setSnapGuideTimeMs(null);
                }
              } else {
                timelineUiStore.setSnapGuideTimeMs(null);
              }
              drag.draft = draft;
              setPreview(drag.draft);
            }, drag);
          }}
          onPointerUp={(event) => {
            const drag = gesture.finish(event);
            timelineUiStore.setSnapGuideTimeMs(null);
            if (!drag) return;
            event.preventDefault();
            event.stopPropagation();
            const snapshot = editorProjectStore.getSnapshot();
            if (
              !snapshot ||
              !canCommitStandaloneAudioGesture(drag.identity, {
                projectInstanceId: editorProjectStore.getProjectInstanceId(),
                revision: snapshot.revision,
                shotId: shotStore.getCurrentShotId() ?? '',
                clipId: clip.id,
                selectedClipId: audioClipSelectionStore.getSelectedAudioClipId(),
              })
            ) {
              return;
            }
            attempt(() => {
              if (drag.conflict) throw drag.conflict;
              if (drag.kind === 'move') audioClipStore.move(clip.id, drag.draft.startMs);
              else if (drag.kind === 'start') audioClipStore.trimStart(clip.id, drag.draft.startMs);
              else audioClipStore.trimEnd(clip.id, drag.draft.endMs);
            });
          }}
          onPointerCancel={(event) => {
            event.stopPropagation();
            timelineUiStore.setSnapGuideTimeMs(null);
            gesture.finish(event);
          }}
          onLostPointerCapture={gesture.lostCapture}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || event.defaultPrevented || isImeComposingEvent(event)) return;
            if (event.key === 'Delete' || event.key === 'Backspace') {
              event.preventDefault();
              event.stopPropagation();
              attempt(() => audioClipStore.remove(clip.id));
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              audioClipSelectionStore.select(clip.id);
            } else handleKey(event, 'move');
          }}
        >
          {waveform}
          <span className="timeline-audio-clip-label">{displayName}</span>
          {selected
            ? (['start', 'end'] as const).map((kind) => (
                <span
                  key={kind}
                  role="button"
                  tabIndex={0}
                  aria-label={kind === 'start' ? '裁剪音频起点' : '裁剪音频终点'}
                  className={`standalone-audio-trim standalone-audio-trim-${kind}`}
                  data-testid={`standalone-audio-trim-${kind}`}
                  onPointerDown={(event) => begin(event, kind)}
                  onKeyDown={(event) => handleKey(event, kind)}
                >
                  <span aria-hidden="true">Ⅱ</span>
                </span>
              ))
            : null}
          {error ? (
            <span className="timeline-audio-clip-error" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </ContextMenu.Trigger>
      {confirmDialog}
      <ContextMenu.Portal>
        <ContextMenu.Content className="workbench-menu">
          <ContextMenu.Item
            disabled={!canSplitAtPlayhead}
            onSelect={() => attempt(() => audioClipStore.split(clip.id, timelineUiStore.getSnapshot().currentTimeMs))}
          >
            在播放头分割
          </ContextMenu.Item>
          <ContextMenu.Item
            disabled={suspended}
            onSelect={() => attempt(() => audioClipStore.duplicate(clip.id))}
          >
            创建副本
          </ContextMenu.Item>
          <ContextMenu.Item
            disabled={suspended}
            onSelect={() => attempt(() => audioClipStore.resetTrim(clip.id))}
          >
            恢复完整裁剪
          </ContextMenu.Item>
          {onOpenInspector ? (
            <ContextMenu.Item
              onSelect={() => {
                audioClipSelectionStore.select(clip.id);
                onOpenInspector();
              }}
            >
              在属性检查器中查看
            </ContextMenu.Item>
          ) : null}
          <ContextMenu.Separator />
          <ContextMenu.Item
            data-danger="true"
            disabled={suspended}
            onSelect={() => attempt(() => audioClipStore.remove(clip.id))}
          >
            删除音频片段
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
