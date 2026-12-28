import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import type { ArsenalCard, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { Invoke } from './FlaPictureGrid';

type Frame = Extract<FlaLibraryResult, { kind: 'motion' }>;
export type MotionItem = (ArsenalCard | Pick<ArsenalCard, 'candidate' | 'id' | 'frameCount'>) & { expectedDigest?: string };
type Samples = Map<string, Frame>;
export type GuardedMotionItem = MotionItem & { expectedDigest: string };
type Manual = { cards: [GuardedMotionItem, GuardedMotionItem]; requested: [number, number]; pending: boolean };
const last = 7;

// Only ever sample the hovered row. Pair members share the same relative time
// even when their authored frame counts differ. Never replace the saved cover.
export function useArsenalMotion(invoke: Invoke, locked: boolean, onGuardRejected?: () => void) {
  const [enabled, setEnabled] = useState(true);
  const [samples, setSamples] = useState<Samples>();
  const [manual, setManual] = useState<Manual>();
  const manualRef = useRef<Manual | undefined>(undefined);
  const manualGeneration = useRef(0);
  const stopManual = useRef<(() => void) | undefined>(undefined);
  const hover = useRef<{ stop(): void; seek(value: number): void } | undefined>(undefined);
  const stop = useCallback(() => {
    hover.current?.stop();
    hover.current = undefined;
    ++manualGeneration.current;
    stopManual.current?.();
    stopManual.current = undefined;
    manualRef.current = undefined;
    setManual(undefined);
    setSamples(undefined);
  }, []);
  useEffect(() => stop, [stop, invoke, enabled, locked]);

  function start(cards: MotionItem[]) {
    if (manualRef.current) return;
    stop();
    if (!enabled || locked || !cards.some(c => c.frameCount > 1)) return;
    let cancelled = false, pending = false, started = false;
    let index = 0, desired: number | undefined;
    const current = new Map<string, ArsenalCard['candidate']>();
    const cache = new Map<number, Samples>();
    const guarded = cards.some(card => !!card.expectedDigest);
    let timer = window.setTimeout(() => void play(), 340);

    async function play() {
      if (pending || cancelled) return;
      pending = started = true;
      const slot = desired ?? index;
      desired = undefined;
      const frames = guarded ? new Map<string, Frame>() : cache.get(slot) ?? new Map<string, Frame>();
      if (guarded || !cache.has(slot)) {
        for (const card of cards) {
          const { id, frameCount } = card;
          if (cancelled) return;
          if (frameCount <= 1) continue;
          if (card.expectedDigest || !('source' in card)) current.set(id, card.candidate);
          if (!current.has(id)) {
            const saved = await invoke({ kind: 'shelf', action: { type: 'reconnect', id } }).catch(() => null);
            if (cancelled) return;
            if (saved?.kind === 'shelf' && saved.items[0]?.id === id) current.set(id, saved.items[0].candidate);
          }
          const candidate = current.get(id);
          if (!candidate) continue;
          const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex } = candidate;
          const sample = await invoke({ kind: 'motion', relativePath, sourceVersion,
            ...(sourceTimelineIndex === undefined ? { libraryItemName } : { sourceTimelineIndex }),
            ...(archiveEntry ? { archiveEntry } : {}), position: slot / last, ...(card.expectedDigest && { expectedDigest: card.expectedDigest }) }).catch(() => null);
          if (sample?.kind === 'motion') frames.set(id, sample);
        }
        if (frames.size && !guarded) cache.set(slot, frames);
      }
      if (cancelled) return;
      pending = false;
      if (desired !== undefined && desired !== slot) { void play(); return; }
      if (!frames.size || guarded && frames.size !== cards.filter(card => card.frameCount > 1).length) {
        stop(); if (guarded) onGuardRejected?.(); return;
      }
      setSamples(frames);
      index = (slot + 1) % (last + 1);
      timer = window.setTimeout(() => void play(), 190);
    }
    hover.current = {
      stop() {
        cancelled = true;
        window.clearTimeout(timer);
        if (started) void invoke({ kind: 'motion-stop' }).catch(() => undefined);
      },
      seek(value) {
        if (!started) return;
        window.clearTimeout(timer);
        desired = Math.round(value * last);
        if (!pending) timer = window.setTimeout(() => void play(), 45);
      },
    };
  }
  async function compareFrames(cards: [GuardedMotionItem, GuardedMotionItem], requested: [number, number]) {
    if (locked || cards.some((card, index) => !Number.isSafeInteger(requested[index]) ||
      requested[index]! < 0 || requested[index]! >= card.frameCount)) return;
    // Native work is paced by explicit user requests, not a fake media clock.
    // Starting or leaving a manual review cancels the previous hover/operation.
    stop();
    const generation = manualGeneration.current;
    const pending: Manual = { cards, requested, pending: true };
    manualRef.current = pending;
    setManual(pending);
    stopManual.current = () => { void invoke({ kind: 'motion-stop' }).catch(() => undefined); };
    const target = (card: GuardedMotionItem, frameIndex: number) => {
      const { relativePath, sourceVersion, archiveEntry, libraryItemName, sourceTimelineIndex } = card.candidate;
      return { relativePath, sourceVersion, ...(sourceTimelineIndex === undefined ? { libraryItemName } : { sourceTimelineIndex }),
        ...(archiveEntry && { archiveEntry }), expectedDigest: card.expectedDigest, frameIndex, frameCount: card.frameCount };
    };
    const response = await invoke({ kind: 'motion-compare', candidates: [target(cards[0], requested[0]),
      target(cards[1], requested[1])] }).catch(() => null);
    if (manualGeneration.current !== generation) return;
    stopManual.current = undefined;
    if (response?.kind !== 'motion-compare') { stop(); onGuardRejected?.(); return; }
    const frames = new Map<string, Frame>();
    for (const [index, frame] of response.samples.entries()) {
      if (frame && frame.frameIndex === requested[index] && frame.frameCount === cards[index]!.frameCount)
        frames.set(cards[index]!.id, frame);
    }
    setSamples(frames);
    const done = { ...pending, pending: false };
    manualRef.current = done;
    setManual(done);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width) hover.current?.seek(Math.min(1, Math.max(0, (event.clientX - left) / width)));
  }
  return { enabled, toggle: () => setEnabled(v => !v), start, stop, move, samples, manual, compareFrames };
}
