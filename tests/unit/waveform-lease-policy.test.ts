import { describe, expect, it } from 'vitest';
import {
  MAX_VISIBLE_WAVEFORM_LEASES,
  planWaveformLeases,
} from '../../src/renderer/features/timeline/waveformLeasePolicy';

const candidates = (count: number, selectedIndex = 0) =>
  Array.from({ length: count }, (_, index) => ({
    key: `clip-${index}`,
    selected: index === selectedIndex,
  }));

describe('planWaveformLeases', () => {
  it('admits up to the shared lease budget and queues the rest instead of failing them', () => {
    const plan = planWaveformLeases({ candidates: candidates(7), inFlight: [], settled: [] });
    expect(plan.start).toHaveLength(MAX_VISIBLE_WAVEFORM_LEASES);
    expect(plan.start).toEqual(['clip-0', 'clip-1', 'clip-2', 'clip-3', 'clip-4', 'clip-5']);
    expect(plan.abort).toEqual([]);
  });

  it('stays inside the budget while every slot is in flight', () => {
    const plan = planWaveformLeases({
      candidates: candidates(7),
      inFlight: ['clip-1', 'clip-2', 'clip-3', 'clip-4', 'clip-5', 'clip-6'],
      settled: ['clip-0'],
    });
    expect(plan.start).toEqual([]);
    expect(plan.abort).toEqual([]);
  });

  it('admits the next queued clip once a read settles', () => {
    const plan = planWaveformLeases({
      candidates: candidates(8),
      inFlight: ['clip-2', 'clip-3', 'clip-4', 'clip-5', 'clip-6'],
      settled: ['clip-0', 'clip-1'],
    });
    expect(plan.start).toEqual(['clip-7']);
  });

  it('never restarts settled or failed clips', () => {
    const plan = planWaveformLeases({
      candidates: candidates(3),
      inFlight: [],
      settled: ['clip-0', 'clip-1', 'clip-2'],
    });
    expect(plan.start).toEqual([]);
    expect(plan.abort).toEqual([]);
  });

  it('releases leases for clips that left the viewport', () => {
    const plan = planWaveformLeases({
      candidates: candidates(2),
      inFlight: ['clip-0', 'clip-2'],
      settled: [],
    });
    expect(plan.abort).toEqual(['clip-2']);
  });

  it('releases settled leases for clips that left the viewport', () => {
    const plan = planWaveformLeases({
      candidates: candidates(2),
      inFlight: [],
      settled: ['clip-0', 'clip-2'],
    });
    expect(plan.abort).toEqual(['clip-2']);
    expect(plan.start).toEqual(['clip-1']);
  });

  it('releases the previous key when selection, crop or asset identity changes it', () => {
    const plan = planWaveformLeases({
      candidates: [{ key: 'clip-0@selected:400', selected: true }, { key: 'clip-1', selected: false }],
      inFlight: [],
      settled: ['clip-0@selected:0'],
    });
    expect(plan.abort).toEqual(['clip-0@selected:0']);
    expect(plan.start).toEqual(['clip-0@selected:400', 'clip-1']);
  });

  it('keeps remembered failures out of the abort list because they hold no lease', () => {
    const plan = planWaveformLeases({ candidates: [], inFlight: [], settled: [], failed: ['gone'] });
    expect(plan.abort).toEqual([]);
    expect(plan.start).toEqual([]);
  });

  it('keeps the retained lease set bounded across three viewport batches', () => {
    const batches = [0, 1, 2].map(batch =>
      Array.from({ length: 6 }, (_, index) => ({ key: `b${batch}-${index}`, selected: false })));
    const leases = new Set<string>();
    const settled = new Set<string>();
    const counts: number[] = [];
    for (const batch of batches) {
      const inFlight = [...leases].filter(key => !settled.has(key));
      const settledNow = [...settled].filter(key => leases.has(key));
      const plan = planWaveformLeases({ candidates: batch, inFlight, settled: settledNow });
      for (const key of plan.abort) {
        leases.delete(key);
        settled.delete(key);
      }
      for (const key of plan.start) {
        leases.add(key);
        settled.add(key);
      }
      counts.push(leases.size);
    }
    expect(counts).toEqual([6, 6, 6]);
  });

  it('gives the selected clip priority by preempting the newest non-selected read', () => {
    const plan = planWaveformLeases({
      candidates: [
        { key: 'selected', selected: true },
        { key: 'a', selected: false },
        { key: 'b', selected: false },
        { key: 'c', selected: false },
        { key: 'd', selected: false },
        { key: 'e', selected: false },
        { key: 'f', selected: false },
      ],
      inFlight: ['a', 'b', 'c', 'd', 'e', 'f'],
      settled: [],
    });
    expect(plan.abort).toEqual(['f']);
    expect(plan.start).toEqual(['selected']);
  });

  it('does not preempt when the selected clip is already in flight', () => {
    const plan = planWaveformLeases({
      candidates: candidates(7, 3),
      inFlight: ['clip-0', 'clip-1', 'clip-2', 'clip-3', 'clip-4', 'clip-5'],
      settled: [],
    });
    expect(plan.abort).toEqual([]);
    expect(plan.start).toEqual([]);
  });

  it('honours an explicit capacity below the shared budget', () => {
    const plan = planWaveformLeases({ candidates: candidates(5), inFlight: [], settled: [], capacity: 2 });
    expect(plan.start).toEqual(['clip-0', 'clip-1']);
  });
});
