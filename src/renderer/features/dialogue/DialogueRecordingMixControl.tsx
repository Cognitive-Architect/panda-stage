import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { AudioClip } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { AudioSourceCapacityError, isAudioWorkingSetCapacityError, ProductPreviewAudioTransport } from '../../shell/productPreviewAudio';
import { useExportForegroundPlayback } from '../../shell/exportForegroundPlayback';

type Audition = { controller: AbortController; transport: ProductPreviewAudioTransport; timer?: ReturnType<typeof setTimeout>; unsubscribe?: () => void };

/** One real candidate pass through the existing editor playback transport. */
export function DialogueRecordingMixControl({ snapshot, clip, suspended, isCurrent, apply }: {
  snapshot: EditorProjectSnapshot;
  clip: AudioClip;
  suspended: boolean;
  isCurrent: () => boolean;
  apply: (mix: { volume: number; muted: boolean }) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const audition = useRef<Audition | undefined>(undefined);
  const [value, setValue] = useState(String(clip.volume * 100));
  const [muted, setMuted] = useState(clip.muted ?? false);
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState('');
  useExportForegroundPlayback(active);
  const volume = value.trim() ? Number(value) / 100 : NaN;
  const valid = Number.isFinite(volume) && volume >= 0 && volume <= 2;
  const changed = valid && (volume !== clip.volume || muted !== (clip.muted ?? false));
  const current = () => Boolean(!suspended && root.current?.isConnected && !root.current.closest('[inert], [hidden], details:not([open])') && isCurrent());

  const release = useCallback(() => {
    const previous = audition.current;
    audition.current = undefined;
    if (previous?.timer) clearTimeout(previous.timer);
    previous?.unsubscribe?.();
    previous?.controller.abort();
    previous?.transport.dispose();
  }, []);
  const stop = useCallback(() => { release(); setActive(false); }, [release]);
  useLayoutEffect(() => {
    if (suspended) { stop(); return; }
    // Native toggle does not bubble. Observe every containing fold, including
    // the docked inspector's outer voice section.
    const folds: HTMLDetailsElement[] = [];
    for (let fold = root.current?.closest<HTMLDetailsElement>('details'); fold;
      fold = fold.parentElement?.closest<HTMLDetailsElement>('details') ?? null) {
      folds.push(fold);
    }
    const toggle = () => { if (folds.some(fold => !fold.open)) stop(); };
    for (const fold of folds) fold.addEventListener('toggle', toggle);
    // Native toggle can be coalesced if a fold closes and reopens in one turn.
    // Keep this cancellation local to the gesture rather than resume old audio.
    const changes = new MutationObserver(records => {
      if (records.some(record => record.oldValue !== null)) stop();
    });
    for (const fold of folds) changes.observe(fold, { attributes: true, attributeFilter: ['open'], attributeOldValue: true });
    return () => {
      for (const fold of folds) fold.removeEventListener('toggle', toggle);
      changes.disconnect();
      release();
    };
  }, [release, stop, suspended]);

  const listen = async (original: boolean) => {
    if (!current() || (!original && !valid)) return;
    stop();
    setMessage('');
    const candidate = { ...clip, volume: original ? 1 : volume, muted: original ? undefined : muted ? true as const : undefined };
    if (candidate.muted || candidate.volume === 0) {
      setMessage('处理后静音，本段不发声。');
      return;
    }
    const next: Audition = { controller: new AbortController(), transport: new ProductPreviewAudioTransport() };
    audition.current = next;
    setActive(true);
    const stillCurrent = () => audition.current === next && current();
    // Cancel even before a coalesced React presentation sees the edit;
    // resume() and readEditorClip() may both settle asynchronously.
    const recheck = () => { if (audition.current === next && !current()) stop(); };
    const subscriptions = [editorProjectStore.subscribe(recheck), shotStore.subscribe(recheck), dialogueSelectionStore.subscribe(recheck)];
    next.unsubscribe = () => subscriptions.forEach(unsubscribe => unsubscribe());
    try {
      const samples = await next.transport.readEditorClip(snapshot, clip, next.controller.signal);
      if (!stillCurrent()) { if (audition.current === next) stop(); return; }
      if (!samples || !await next.transport.auditionEditorWindow([{ samples, clip: candidate }],
        { startMs: clip.startMs, endMs: clip.endMs }, next.controller.signal)) throw new Error('无法安排录音试听。');
      if (!stillCurrent()) { if (audition.current === next) stop(); return; }
      next.timer = setTimeout(() => { if (audition.current === next) stop(); }, clip.endMs - clip.startMs + 100);
    } catch (error) {
      if (!stillCurrent()) { if (audition.current === next) stop(); return; }
      stop();
      setMessage(error instanceof AudioSourceCapacityError
        ? '音频超过 64 MiB，无法试听；未核对完整录音。'
        : isAudioWorkingSetCapacityError(error) ? '试听空间不足，请关闭其他试听后重试。' : '无法试听当前录音，请核对音源与设备。');
    }
  };
  const change = (action: () => void) => { stop(); setMessage(''); action(); };
  // Suspension hides the controls, not the identity-bound draft state.
  if (suspended) return null;
  return <div ref={root} className="dialogue-voice-duration-tools">
    <label className="dialogue-field">后期音量（%）
      <input aria-label="对白后期音量" type="number" min="0" max="200" step="any" value={value}
        onChange={event => change(() => setValue(event.target.value))} />
    </label>
    <label><input type="checkbox" checked={muted} onChange={event => change(() => setMuted(event.target.checked))} /> 本句静音</label>
    <button type="button" onClick={() => void listen(true)}>试听原音</button>
    <button type="button" disabled={!valid} onClick={() => void listen(false)}>试听处理后</button>
    {active && <button type="button" onClick={stop}>停止混音试听</button>}
    <button type="button" onClick={() => change(() => { setValue('100'); setMuted(false); })}>恢复原音量</button>
    <button type="button" className="dialogue-secondary-action" disabled={!changed} onClick={() => {
      if (!current() || !changed) return;
      stop();
      apply({ volume, muted });
    }}>应用混音</button>
    {message && <p role="status">{message}</p>}
  </div>;
}
