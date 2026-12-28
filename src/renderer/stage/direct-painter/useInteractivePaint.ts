import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { DirectStagePainter } from './DirectStagePainter';

/** Keep failures local to a shot and redraw its latest frame when the subtitle font arrives. */
export function useInteractivePaint(scope: string) {
  const [failedScope, setFailedScope] = useState<string>();
  const [readyFonts, setReadyFonts] = useState<Promise<FontFaceSet>>();
  const pendingFonts = useRef<Promise<FontFaceSet> | null>(null);
  useLayoutEffect(() => () => { pendingFonts.current = null; }, [scope]);

  const paint = useCallback((painter: DirectStagePainter, ...args: Parameters<DirectStagePainter['paintFrame']>) => {
    try {
      painter.paintFrame(...args);
    } catch {
      // Context allocation can fail on the destination or an intermediate effect surface.
      painter.clearCaches();
      setFailedScope(scope);
      return;
    }
    if (!args[2]?.captions?.length || document.fonts?.status !== 'loading') return;
    const generation = document.fonts.ready;
    if (generation === readyFonts || generation === pendingFonts.current) return;
    pendingFonts.current = generation;
    void generation.then(() => {
      if (pendingFonts.current !== generation) return;
      painter.clearCaches(true);
      // Changing the paint callback reruns the layout effect with current assets and time.
      setReadyFonts(generation);
    });
  }, [scope, readyFonts]);
  return { paint, failed: failedScope === scope };
}
