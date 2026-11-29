/**
 * Admission policy for timeline waveform reads.
 *
 * The timeline only keeps a bounded number of audio reads in flight. Visible
 * clips beyond that budget are queued, not failed: as soon as one read settles
 * the next queued clip is admitted, so scrolling a dense shot eventually shows
 * every real waveform without raising the concurrency budget. The selected
 * clip keeps priority and may preempt the newest non-selected read.
 */
export const MAX_VISIBLE_WAVEFORM_LEASES = 6;

export interface WaveformLeaseCandidate {
  key: string;
  selected: boolean;
}

export interface WaveformLeasePlanInput {
  /** Ordered candidates: the selected clip first, then the remaining visible clips. */
  candidates: readonly WaveformLeaseCandidate[];
  /** Keys whose read is currently in flight. */
  inFlight: readonly string[];
  /** Keys that already produced real samples or a real read failure. */
  settled: readonly string[];
  capacity?: number;
}

export interface WaveformLeasePlan {
  /** Leases to release: out-of-view keys, plus a preempted non-selected read. */
  abort: string[];
  /** Keys to read next, in candidate order, within the remaining capacity. */
  start: string[];
}

export function planWaveformLeases({
  candidates,
  inFlight,
  settled,
  capacity = MAX_VISIBLE_WAVEFORM_LEASES,
}: WaveformLeasePlanInput): WaveformLeasePlan {
  const wanted = new Set(candidates.map((entry) => entry.key));
  const abort = inFlight.filter((key) => !wanted.has(key));
  const remaining = inFlight.filter((key) => wanted.has(key));
  const settledKeys = new Set(settled);
  const active = new Set(remaining);
  const selected = candidates.find((entry) => entry.selected);
  if (
    selected &&
    remaining.length >= capacity &&
    !settledKeys.has(selected.key) &&
    !active.has(selected.key)
  ) {
    const victim = [...remaining].reverse().find((key) => key !== selected.key);
    if (victim !== undefined) {
      abort.push(victim);
      active.delete(victim);
      remaining.splice(remaining.indexOf(victim), 1);
    }
  }
  const start = candidates
    .filter((entry) => !settledKeys.has(entry.key) && !active.has(entry.key) && !abort.includes(entry.key))
    .slice(0, Math.max(0, capacity - remaining.length))
    .map((entry) => entry.key);
  return { abort, start };
}
