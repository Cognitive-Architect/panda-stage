let paused = false;
let generation = 0;
const listeners = new Set<() => void>();

export const isDesktopAutomationPaused = () => paused;
export const getDesktopAutomationPauseGeneration = () => generation;

export function subscribeDesktopAutomationPause(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setDesktopAutomationPaused(next: boolean): void {
  if (paused === next) return;
  paused = next;
  if (paused) generation += 1;
  for (const listener of listeners) listener();
}
