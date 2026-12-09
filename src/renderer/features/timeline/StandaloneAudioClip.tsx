import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AudioClip, Project } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { shotStore } from '../../stores/shotStore';
import { isImeComposingEvent } from '../../ui/keyboard';
import { canCommitStandaloneAudioGesture, standaloneAudioPreview, type StandaloneAudioGestureIdentity, type StandaloneAudioGestureKind } from './standaloneAudioGesture';
import { timeToPx } from './timeGeometry';
import { useClipPointerSession } from './useClipPointerSession';

interface Drag {
  kind: StandaloneAudioGestureKind;
  identity: StandaloneAudioGestureIdentity;
  project: Project;
  originX: number;
  scale: number;
  origin: AudioClip;
  draft: AudioClip;
}

export function StandaloneAudioClip({ clip, displayName, shotId, pixelsPerMs, selected, waveform, suspended = false }: {
  clip: AudioClip; displayName: string; shotId: string; pixelsPerMs: number; selected: boolean;
  waveform?: ReactNode;
  suspended?: boolean;
}): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<AudioClip | null>(null);
  const gesture = useClipPointerSession<Drag>(JSON.stringify([shotId, clip.id]), setPreview, suspended);
  const [error, setError] = useState<string | null>(null);
  const shown = preview ?? clip;
  useLayoutEffect(() => {
    if (!selected) gesture.finish();
  }, [selected]);

  const attempt = (action: () => void): void => {
    try { action(); setError(null); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '音频片段调整失败。'); }
  };
  const begin = (event: React.PointerEvent<HTMLElement>, kind: StandaloneAudioGestureKind): void => {
    event.preventDefault(); event.stopPropagation();
    if (event.button !== 0 || pixelsPerMs <= 0 || suspended || gesture.isActive()) return;
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) return;
    audioClipSelectionStore.select(clip.id);
    root.current?.focus();
    gesture.start(event, root.current, {
      kind, project: snapshot.project,
      identity: { projectInstanceId: editorProjectStore.getProjectInstanceId(), revision: snapshot.revision, shotId, clipId: clip.id },
      originX: event.clientX, scale: pixelsPerMs, origin: clip, draft: clip,
    });
    setPreview(clip); setError(null);
  };
  const handleKey = (event: React.KeyboardEvent<HTMLElement>, kind: StandaloneAudioGestureKind): void => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault(); event.stopPropagation();
    audioClipSelectionStore.select(clip.id);
    const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1000 : 100);
    attempt(() => {
      if (kind === 'move') audioClipStore.move(clip.id, clip.startMs + delta);
      else if (kind === 'start') audioClipStore.trimStart(clip.id, clip.startMs + delta);
      else audioClipStore.trimEnd(clip.id, clip.endMs + delta);
    });
  };
  return <div
    ref={root} role="button" tabIndex={0} aria-label={`${clip.role === 'bgm' ? 'BGM' : '音效'}：${displayName}`}
    aria-pressed={selected}
    className={`timeline-audio-clip standalone-audio-clip${selected ? ' selected' : ''}`}
    data-testid="standalone-audio-clip" data-audio-clip-id={clip.id} data-role={clip.role}
    data-start-ms={shown.startMs} data-end-ms={shown.endMs} data-offset-ms={shown.offsetMs} data-selected={String(selected)}
    style={{ left: timeToPx(shown.startMs, pixelsPerMs), width: Math.max(24, timeToPx(shown.endMs - shown.startMs, pixelsPerMs)) }}
    onClick={event => {
      event.stopPropagation();
      if (event.detail === 0 || pixelsPerMs <= 0) audioClipSelectionStore.select(clip.id);
    }}
    onPointerDown={event => begin(event, 'move')}
    onPointerMove={event => {
      const drag = gesture.draftFor(event);
      if (!drag) return;
      event.stopPropagation();
      attempt(() => {
        drag.draft = standaloneAudioPreview(drag.project, shotId, drag.origin, drag.kind, event.clientX - drag.originX, drag.scale);
        setPreview(drag.draft);
      });
    }}
    onPointerUp={event => {
      const drag = gesture.finish(event);
      if (!drag) return;
      event.preventDefault(); event.stopPropagation();
      const snapshot = editorProjectStore.getSnapshot();
      if (!snapshot || !canCommitStandaloneAudioGesture(drag.identity, {
        projectInstanceId: editorProjectStore.getProjectInstanceId(), revision: snapshot.revision,
        shotId: shotStore.getCurrentShotId() ?? '', clipId: clip.id,
        selectedClipId: audioClipSelectionStore.getSelectedAudioClipId(),
      })) return;
      attempt(() => {
        if (drag.kind === 'move') audioClipStore.move(clip.id, drag.draft.startMs);
        else if (drag.kind === 'start') audioClipStore.trimStart(clip.id, drag.draft.startMs);
        else audioClipStore.trimEnd(clip.id, drag.draft.endMs);
      });
    }}
    onPointerCancel={event => { event.stopPropagation(); gesture.finish(event); }}
    onLostPointerCapture={gesture.lostCapture}
    onKeyDown={event => {
      if (event.target !== event.currentTarget || event.defaultPrevented || isImeComposingEvent(event)) return;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault(); event.stopPropagation(); attempt(() => audioClipStore.remove(clip.id));
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); audioClipSelectionStore.select(clip.id);
      } else handleKey(event, 'move');
    }}
  >
    {waveform}
    <span className="timeline-audio-clip-label">{displayName}</span>
    {selected ? (['start', 'end'] as const).map(kind => <span
      key={kind} role="button" tabIndex={0} aria-label={kind === 'start' ? '裁剪音频起点' : '裁剪音频终点'}
      className={`standalone-audio-trim standalone-audio-trim-${kind}`} data-testid={`standalone-audio-trim-${kind}`}
      onPointerDown={event => begin(event, kind)} onKeyDown={event => handleKey(event, kind)}
    ><span aria-hidden="true">Ⅱ</span></span>) : null}
    {error ? <span className="timeline-audio-clip-error" role="alert">{error}</span> : null}
  </div>;
}
