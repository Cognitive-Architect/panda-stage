import { useEffect, useRef, useState } from 'react';
import type { ArsenalRehearsal, FlaLibraryClip, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { Invoke } from './FlaPictureGrid';
import { playbackIndex } from './arsenalStaging';

export type StagePreview = Extract<FlaLibraryResult, { kind: 'preview' }>;

export function useArsenalRehearsal(invoke: Invoke, selection?: StagePreview, range?: FlaLibraryClip) {
  const jobId = selection?.jobId;
  const previewId = selection?.previewId;
  const [clip, setClip] = useState<ArsenalRehearsal>();
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const cancel = useRef<(() => void) | undefined>(undefined);
  const at = useRef(0);
  useEffect(() => {
    setPlaying(false);
    setPending(false);
    setClip(undefined);
    setMessage('');
    return () => cancel.current?.();
  }, [jobId, previewId, invoke, range?.startFrameIndex, range?.endFrameIndex, range?.subject?.sourceLayerName,
    range?.subject?.occurrenceSymbol, range?.subject?.sourceAddress, range?.subjectOnly]);

  useEffect(() => {
    if (!clip || !playing) return;
    const start = performance.now();
    const first = at.current;
    const { fps, frames } = clip;
    const period = 1000 / fps;
    // Electron may throttle animation-frame callbacks independently of the media clock.
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const elapsed = performance.now() - start;
      const index = playbackIndex(first, fps, frames.length, elapsed);
      if (index !== at.current) setPosition(at.current = index);
      timer = setTimeout(tick, Math.ceil(period - elapsed % period));
    }
    timer = setTimeout(tick, Math.ceil(period));
    return () => clearTimeout(timer);
  }, [clip, playing]);

  function seek(index: number) {
    setPlaying(false);
    setPosition(at.current = index);
  }
  async function toggle() {
    if (!jobId || !previewId) return;
    if (pending) {
      cancel.current?.();
      setPending(false);
      setMessage('');
      return;
    }
    if (clip) { setPlaying(!playing); return; }
    setPending(true);
    setMessage('生成逐帧预览');
    let disposed = false;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      const progress = await invoke({ kind: 'rehearsal-progress', jobId, previewId }).catch(() => null);
      polling = false;
      if (!disposed && progress?.kind === 'rehearsal-progress') {
        setMessage(progress.done === progress.total ? '准备播放' : '生成 ' + progress.done + ' / ' + progress.total);
      }
    }, 500);
    cancel.current = () => {
      disposed = true;
      window.clearInterval(timer);
      cancel.current = undefined;
      void invoke({ kind: 'rehearsal-stop', jobId, previewId }).catch(() => undefined);
    };
    try {
      const result = await invoke({ kind: 'rehearse', jobId, previewId, ...(range ? { clip: range } : {}) });
      if (disposed) return;
      if (result?.kind !== 'rehearsal') throw Error('暂时无法连续试播。');
      setClip(result);
      setPosition(at.current = 0);
      setPlaying(true);
      setMessage(result.receipt === 'unavailable' ? '试播已生成，试演档案未保存。' : '');
    } catch (e) {
      if (!disposed) setMessage(e instanceof Error ? e.message : '暂时无法连续试播。');
    } finally {
      if (!disposed) {
        disposed = true;
        window.clearInterval(timer);
        cancel.current = undefined;
        setPending(false);
      }
    }
  }
  return { clip, frame: clip?.frames[position], position, playing, pending, message, seek, toggle };
}
