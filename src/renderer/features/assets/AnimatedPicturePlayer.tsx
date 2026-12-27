import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { sampleTimedFrames } from '../../../domain/selectors/animationSourceTimeline';
import { Button } from '../../ui';

type Picture = { pngBase64: string; durationMs: number };

export function AnimatedPicturePlayer({ name, frames, playCount }: {
  name: string; frames: Picture[]; playCount: number;
}) {
  const [index, setIndex] = useState(0);
  const [status, setStatus] = useState<'playing' | 'paused' | 'ended'>('playing');
  const cursor = useRef(0);
  const timing = useMemo(() => {
    let length = 0;
    const entries = frames.map(({ durationMs }) => {
      const startMs = length;
      length += durationMs;
      return { startMs, durationMs };
    });
    return { entries, length };
  }, [frames]);
  useEffect(() => {
    if (status !== 'playing') return;
    const start = performance.now() - cursor.current;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const elapsed = performance.now() - start;
      if (playCount > 0 && elapsed >= timing.length * playCount) {
        setIndex(frames.length - 1);
        setStatus('ended');
        return;
      }
      const sample = sampleTimedFrames(timing.entries, elapsed, 'loop')!;
      const frame = timing.entries[sample.sourceFrameIndex]!;
      setIndex(sample.sourceFrameIndex);
      timer = setTimeout(tick, Math.max(1, Math.ceil(frame.startMs + frame.durationMs - sample.internalTimeMs)));
    };
    tick();
    return () => { clearTimeout(timer); cursor.current = performance.now() - start; };
  }, [frames, playCount, status, timing]);
  return <>
    <img alt={name} src={'data:image/png;base64,' + frames[index]!.pngBase64} />
    <Button className="arsenal-motion" onClick={() => {
      if (status === 'ended') cursor.current = 0;
      setStatus(status === 'playing' ? 'paused' : 'playing');
    }}>{status === 'playing' ? <Pause size={15} /> : <Play size={15} />}
      {status === 'playing' ? '暂停' : status === 'paused' ? '继续' : '重播'}</Button>
  </>;
}
