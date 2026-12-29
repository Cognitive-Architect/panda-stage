import { useEffect, useRef, useState } from 'react';
import type { Invoke } from './FlaPictureGrid';
import type { MotionItem } from './useArsenalMotion';
import { previewFrames, type Lane, type Pair, type Sample } from './auditionClock';

type Frames = Map<number, Sample | null>;

async function read(invoke: Invoke, card: MotionItem, frame: number) {
  const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex } = card.candidate;
  const sample = await invoke({ kind: 'motion', relativePath, sourceVersion,
    ...(sourceTimelineIndex === undefined ? { libraryItemName } : { sourceTimelineIndex }),
    ...(archiveEntry && { archiveEntry }), ...(card.expectedDigest && { expectedDigest: card.expectedDigest }),
    position: card.frameCount === 1 ? 0 : frame / (card.frameCount - 1) }).catch(() => null);
  return sample?.kind === 'motion' && sample.frameCount === card.frameCount && sample.frameIndex === frame ? sample : null;
}

/** Use the same guarded preview reader as the shelf. Native requests serialize
 * on the single rasterizer. No edit lease, saved clip or trial archive. */
export function useAuditionFrames(cards: Pair<MotionItem>, invoke: Invoke) {
  const [samples, setSamples] = useState<Pair<Frames>>([new Map(), new Map()]);
  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState('');
  const generation = useRef(0);
  const queue = useRef(Promise.resolve());
  const wanted = useRef<Pair<number>>([-1, -1]);
  useEffect(() => {
    const token = ++generation.current;
    const pending: Pair<Frames> = [new Map(), new Map()];
    setReady(false); setSamples([new Map(), new Map()]);
    void (async () => {
      for (const lane of [0, 1] as const) {
        const card = cards[lane];
        const frames = previewFrames(card.frameCount);
        for (const [index, f] of frames.entries()) {
          if (token !== generation.current) return;
          if (index % 8 === 0) setProgress((lane ? 'B ' : 'A ') + (index + 1) + ' / ' + frames.length);
          const sample = await read(invoke, card, f);
          if (token !== generation.current) return;
          pending[lane].set(f, sample);
          if (index === 0 || index % 8 === 7 || index === frames.length - 1)
            setSamples([new Map(pending[0]), new Map(pending[1])]);
        }
      }
      setReady(true);
    })();
    return () => { generation.current++; void invoke({ kind: 'motion-stop' }).catch(() => undefined); };
  }, [invoke, cards]);

  function request(lane: Lane, frame: number) {
    const token = generation.current;
    wanted.current[lane] = frame;
    if (samples[lane].get(frame)) return;
    queue.current = queue.current.then(async () => {
      if (token !== generation.current || wanted.current[lane] !== frame) return;
      const exact = await read(invoke, cards[lane], frame);
      if (token !== generation.current) return;
      setSamples(previous => {
        const next: Pair<Frames> = [...previous];
        next[lane] = new Map(previous[lane]).set(frame, exact);
        return next;
      });
    });
  }
  return { ready, progress, samples, request };
}
