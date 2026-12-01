/**
 * Admission policy for timeline waveform reads.
 *
 * The timeline only keeps a bounded number of audio reads in flight. Visible
 * clips beyond that budget are queued, not failed: as soon as one read settles
 * the next queued clip is admitted, so scrolling a dense shot eventually shows
 * every real waveform without raising the concurrency budget. The selected
 * clip keeps priority and may preempt the newest non-selected read.
 *
 * Settled leases are released as soon as their clip leaves the candidate set
 * (scrolled away, selection/crop/asset identity changed). Keeping them would
 * pin the decoded buffer through the transport's consumer lease and make the
 * working set grow with every batch instead of staying at the visible window.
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
  /** Keys whose read already settled and still hold a lease. */
  settled: readonly string[];
  /** Remembered failures without an active lease; never retried automatically. */
  failed?: readonly string[];
  capacity?: number;
}

export interface WaveformLeasePlan {
  /**
   * Leases to release: out-of-view keys from any state (in flight or settled),
   * plus a preempted non-selected read.
   */
  abort: string[];
  /** Keys to read next, in candidate order, within the remaining capacity. */
  start: string[];
}

export function planWaveformLeases({
  candidates,
  inFlight,
  settled,
  failed = [],
  capacity = MAX_VISIBLE_WAVEFORM_LEASES,
}: WaveformLeasePlanInput): WaveformLeasePlan {
  const wanted = new Set(candidates.map((entry) => entry.key));
  const abort = [...inFlight, ...settled].filter((key) => !wanted.has(key));
  const remaining = inFlight.filter((key) => wanted.has(key));
  const settledKeys = new Set([...settled, ...failed]);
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
