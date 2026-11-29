import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { frameTimeMs, TIMELINE_FPS, type Shot } from '../../domain';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import {
  PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS,
  useProductPreviewAudio,
  type ProductPreviewAudioMasterSnapshot,
} from './productPreviewAudio';
import {
  resolveProductPreviewClockTime,
  resolveProductPreviewTransportAction,
  type ProductPreviewClockAnchor,
} from './productPreviewModel';

type PlaybackStatus = 'idle' | 'preparing' | 'playing';

export function useEditorPlayback(snapshot: EditorProjectSnapshot | null, shot: Shot | undefined,
  instance: number | null, enabled: boolean, auditionStop: RefObject<(() => void) | null>) {
  const [status, setStatus] = useState<PlaybackStatus>('idle');
  const live = useRef({ snapshot, shot, instance, enabled });
  live.current = { snapshot, shot, instance, enabled };
  const intent = useRef<PlaybackStatus>('idle');
  const anchor = useRef<ProductPreviewClockAnchor | null>(null);
  const request = useRef(0);
  const frame = useRef(0);
  const clockGeneration = useRef(0);
  const nextAudioSync = useRef(0);
  const publishing = useRef(false);
  const readMasterSnapshot = useCallback((now: number): ProductPreviewAudioMasterSnapshot => {
    const { snapshot, shot } = live.current;
    const step = anchor.current && shot ? resolveProductPreviewClockTime(anchor.current, now, shot.durationMs) : null;
    return {
      projectRoot: snapshot?.projectRoot ?? '', projectId: snapshot?.project.id ?? '', range: 'shot',
      shotId: shot?.id ?? null, timeMs: step?.timeMs ?? timelineUiStore.getSnapshot().currentTimeMs,
      sampledAtMs: now, playing: Boolean(step && !step.ended), clockGeneration: clockGeneration.current,
    };
  }, []);
  const project = snapshot?.project ?? null;
  const audioInput = useMemo(() => project && ({
    projectRoot: snapshot?.projectRoot ?? '', project, shot: shot ?? null,
    range: 'shot' as const, playing: status === 'playing', seekRevision: clockGeneration.current, readMasterSnapshot,
  }), [project, snapshot?.projectRoot, shot, status, readMasterSnapshot]);
  const audio = useProductPreviewAudio(audioInput);
  const audioInputRef = useRef(audioInput);
  audioInputRef.current = audioInput;
  const audioRef = useRef(audio);
  audioRef.current = audio;

  const publishTime = (timeMs: number, durationMs: number) => {
    const frameTime = timeMs >= durationMs ? durationMs
      : frameTimeMs(Math.floor(timeMs * TIMELINE_FPS / 1_000));
    publishing.current = true;
    try { timelineUiStore.seek(frameTime, durationMs); }
    finally { publishing.current = false; }
  };

  const ownerIsCurrent = () => live.current.enabled && live.current.instance === editorProjectStore.getProjectInstanceId() &&
    live.current.shot?.id === shotStore.getCurrentShotId();

  const stop = (preservePosition = true) => {
    const wasActive = intent.current !== 'idle';
    const current = anchor.current;
    anchor.current = null;
    intent.current = 'idle';
    request.current++;
    clockGeneration.current++;
    window.cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (wasActive) {
      audioRef.current.cancelPlaybackImmediately();
      setStatus('idle');
    }
    if (current && preservePosition && ownerIsCurrent() && live.current.shot) {
      const duration = live.current.shot.durationMs;
      publishTime(resolveProductPreviewClockTime(current, performance.now(), duration).timeMs, duration);
    }
  };

  const syncAudio = () => {
    const input = audioInputRef.current;
    if (input) audioRef.current.syncImmediately({ ...input, playing: true, seekRevision: clockGeneration.current });
  };

  const tick = (now: number) => {
    const current = anchor.current;
    const shot = live.current.shot;
    if (!current || !shot || !ownerIsCurrent() || document.hidden) { stop(false); return; }
    const step = resolveProductPreviewClockTime(current, now, shot.durationMs);
    publishTime(step.timeMs, shot.durationMs);
    if (step.ended) { stop(false); return; }
    if (now >= nextAudioSync.current) {
      nextAudioSync.current = now + PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS;
      syncAudio();
    }
    frame.current = window.requestAnimationFrame(tick);
  };

  const toggle = () => {
    if (intent.current !== 'idle') { stop(); return; }
    const active = live.current;
    if (!active.shot || !active.snapshot || !ownerIsCurrent() || document.hidden) return;
    const duration = active.shot.durationMs;
    const cursor = timelineUiStore.getSnapshot().currentTimeMs;
    const next = resolveProductPreviewTransportAction(cursor, duration, { type: cursor >= duration ? 'replay' : 'play' });
    if (!next.playing) return;
    auditionStop.current?.();
    const generation = ++request.current;
    intent.current = 'preparing';
    setStatus('preparing');
    void audioRef.current.prepareForPlayback(next.timeMs).then(result => {
      if (request.current !== generation) return;
      if (result.reason === 'cancelled' || !ownerIsCurrent() || document.hidden ||
          editorProjectStore.getSnapshot() !== active.snapshot) { stop(false); return; }
      publishTime(next.timeMs, duration);
      const now = performance.now();
      anchor.current = { startedAtMs: now, startTimeMs: next.timeMs };
      clockGeneration.current++;
      nextAudioSync.current = now + PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS;
      intent.current = 'playing';
      setStatus('playing');
      syncAudio();
      frame.current = window.requestAnimationFrame(tick);
    });
  };

  useLayoutEffect(() => {
    let previous = timelineUiStore.getSnapshot().currentTimeMs;
    const unsubscribe = timelineUiStore.subscribe(() => {
      const next = timelineUiStore.getSnapshot().currentTimeMs;
      if (previous === next) return;
      previous = next;
      if (publishing.current || intent.current === 'idle') return;
      if (!ownerIsCurrent() || intent.current === 'preparing') { stop(false); return; }
      const now = performance.now();
      anchor.current = { startedAtMs: now, startTimeMs: next };
      clockGeneration.current++;
      nextAudioSync.current = now + PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS;
      syncAudio();
    });
    const onVisibility = () => { if (document.hidden) stop(); };
    const onBlur = () => stop();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      stop(false);
    };
  }, [instance, shot?.id, shot?.durationMs, enabled]);

  const step = (direction: -1 | 1) => {
    if (!ownerIsCurrent() || !live.current.shot) return;
    stop();
    timelineUiStore.stepFrame(direction, live.current.shot.durationMs);
  };
  return { status, warning: status === 'idle' ? null : audio.warning, toggle, stop, step };
}
