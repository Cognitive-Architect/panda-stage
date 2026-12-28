import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { sampleTimedFrames } from '../../../domain/selectors/animationSourceTimeline';
import type { MediaPreviewFrame } from '../../../shared/fla-library-api';
import { Button } from '../../ui';

export function AnimatedPicturePlayer({ name, frames, playCount, positionMs }: {
  name: string; frames: MediaPreviewFrame[]; playCount: number; positionMs?: { current: number };
}) {
  const [index, setIndex] = useState(0);
  const [status, setStatus] = useState<'playing' | 'paused' | 'ended'>('playing');
  const cursor = useRef(0);
  const timing = useMemo(() => {
    let length = 0;
    return frames.map(({ durationMs }) => {
      const startMs = length;
      length += durationMs;
      return { startMs, durationMs };
    });
  }, [frames]);
  useEffect(() => {
    if (status !== 'playing') return;
    const start = performance.now() - cursor.current;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const elapsed = performance.now() - start;
      const sample = sampleTimedFrames(timing, elapsed, { mode: 'loop', playCount })!;
      setIndex(sample.sourceFrameIndex);
      if (sample.finished) {
        setStatus('ended');
        return;
      }
      const frame = timing[sample.sourceFrameIndex]!;
      timer = setTimeout(tick, Math.max(1, Math.ceil(frame.startMs + frame.durationMs - sample.internalTimeMs)));
    };
    tick();
    return () => { clearTimeout(timer); cursor.current = performance.now() - start; };
  }, [playCount, status, timing]);
  useEffect(() => {
    if (positionMs) positionMs.current = timing[index]!.startMs;
  }, [index, positionMs, timing]);
  const picture = frames[index]!;
  return <>
    <img alt={name} src={'webpBase64' in picture
      ? 'data:image/webp;base64,' + picture.webpBase64 : 'data:image/png;base64,' + picture.pngBase64} />
    <Button className="arsenal-motion" onClick={() => {
      if (status === 'ended') cursor.current = 0;
      setStatus(status === 'playing' ? 'paused' : 'playing');
    }}>{status === 'playing' ? <Pause size={15} /> : <Play size={15} />}
      {status === 'playing' ? '暂停' : status === 'paused' ? '继续' : '重播'}</Button>
  </>;
}
