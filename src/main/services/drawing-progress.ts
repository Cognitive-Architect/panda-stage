/** Sample only the drawing phase. A restored segment advances the playhead
 * without drawing, so its throughput is a poor predictor of the next shot. */
export function trackDrawingProgress(total: number) {
  type Point = { at: number; completed: number; drawn: number; workers: number };
  const samples: Point[] = [];
  return (at: number, completed: number, drawn: number, workers: number): { fps?: number; remainingSeconds?: number } => {
    const previous = samples.at(-1);
    if (previous && (workers !== previous.workers || completed < previous.completed ||
      at - previous.at > 6_000 || completed - previous.completed > drawn - previous.drawn + 2)) samples.length = 0;
    while (samples.length && samples[0]!.at < at - 10_000) samples.shift();
    const first = samples[0];
    if (!first || completed !== previous?.completed) samples.push({ at, completed, drawn, workers });
    if (!first || completed >= total || at - first.at < 2_500 || drawn - first.drawn < 5 ||
      Math.abs((completed - first.completed) - (drawn - first.drawn)) > 2) return {};
    const speed = (completed - first.completed) * 1_000 / (at - first.at);
    if (speed <= 0) return {};
    return { fps: Math.round(speed * 10) / 10, remainingSeconds: Math.ceil((total - completed) / speed) };
  };
}
