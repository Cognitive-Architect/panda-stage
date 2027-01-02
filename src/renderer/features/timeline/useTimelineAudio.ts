import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { AudioClip } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import {
  AudioSourceCapacityError,
  isAudioWorkingSetCapacityError,
  ProductPreviewAudioTransport,
  type EditorAudioClipSamples,
  type EditorAuditionWindow,
} from '../../shell/productPreviewAudio';
import { planWaveformLeases } from './waveformLeasePolicy';

const MAX_FAILED_WAVEFORM_KEYS = 32;

/** A capacity-blocked read keeps a local degraded lease; only real failures are remembered. */
export type TimelineWaveformRead =
  | { status: 'ready'; samples: EditorAudioClipSamples }
  | { status: 'capacity'; samples: null }
  | { status: 'source-capacity'; samples: null }
  | { status: 'unavailable'; samples: null };

type WaveformLease = { controller: AbortController; read?: TimelineWaveformRead };

export function useTimelineAudio(shotId: string | null, clip: AudioClip | undefined, enabled: boolean,
  visible: readonly AudioClip[] = []) {
  const transport = useRef<ProductPreviewAudioTransport | null>(null);
  const candidateAudition = useRef<AbortController | undefined>(undefined);
  const stopCandidateAudition = useCallback(() => {
    candidateAudition.current?.abort();
    candidateAudition.current = undefined;
  }, []);

  const leases = useRef(new Map<string, WaveformLease>());
  const failures = useRef(new Set<string>());
  const plannedKeys = useRef<string | null>(null);
  // Bumped when a read settles so the next queued clip in the bounded window is admitted
  // and the strip re-reads the settled lease.
  const [admitted, admit] = useState(0);
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  const candidates = enabled && snapshot && shotId
    ? [...(clip ? [clip] : []), ...visible.filter(entry => entry.id !== clip?.id)]
      .map(entry => ({ entry, selected: entry.id === clip?.id }))
    : [];
  const readKey = (entry: AudioClip) => {
    const selected = entry.id === clip?.id;
    const asset = snapshot?.project.assets.find(asset => asset.id === entry.assetId);
    return JSON.stringify([instance, shotId, entry.id, entry.assetId, asset?.sha256, entry.offsetMs,
      entry.endMs - entry.startMs, selected ? entry.startMs : null, selected ? entry.volume : null, selected && entry.muted === true]);
  };
  const keys = JSON.stringify(candidates.map(candidate => readKey(candidate.entry)));
  const candidateIds = new Set(candidates.map(candidate => candidate.entry.id));
  // Decoder lease identity intentionally omits nonselected position/gain/mute.
  // Playback intent is stricter: an already captured schedule (including one
  // waiting for AudioContext.resume) must never outlive those edited fields.
  const scheduleKey = JSON.stringify(candidates.map(({ entry }) => [readKey(entry), entry.startMs,
    entry.endMs, entry.offsetMs, entry.volume, entry.muted === true]));
  useLayoutEffect(() => { stopCandidateAudition(); }, [scheduleKey, stopCandidateAudition]);

  const projectRoot = snapshot?.projectRoot ?? null;
  const projectId = snapshot?.project.id ?? null;

  // Retain the audio transport (and its bounded decoded AudioBuffer LRU) per open
  // project instance across shot switches; dispose cleanly when disabled or when
  // switching/reopening projects (including same-name projects).
  useLayoutEffect(() => {
    if (!enabled || instance === null || !projectRoot || !projectId) return;
    const owner = new ProductPreviewAudioTransport();
    transport.current = owner;
    return () => {
      stopCandidateAudition();
      for (const lease of leases.current.values()) lease.controller.abort();
      leases.current.clear();
      failures.current.clear();
      plannedKeys.current = null;
      transport.current = null;
      owner.dispose();
    };
  }, [enabled, instance, projectRoot, projectId, stopCandidateAudition]);

  // On shot leave, immediately stop any playing audition/dialogue leases from the
  // previous shot while returning decoded buffers to the retained transport cache.
  useLayoutEffect(() => {
    return () => {
      stopCandidateAudition();
      for (const lease of leases.current.values()) lease.controller.abort();
      leases.current.clear();
      failures.current.clear();
      plannedKeys.current = null;
    };
  }, [shotId, stopCandidateAudition]);

  useLayoutEffect(() => {
    const owner = transport.current;
    if (!owner || !snapshot) return;
    if (plannedKeys.current !== keys) {
      plannedKeys.current = keys;
      // A capacity lease holds no transport consumer. Releasing the lease (viewport
      // or selection change) may have freed working-set room, so allow one bounded
      // re-read here. The settle -> admit() re-plan below keeps the same keys and
      // must NOT restart it, otherwise a permanently over-budget clip would spin.
      // A native single-file limit does not benefit from memory being freed.
      for (const [key, lease] of leases.current) {
        if (lease.read?.status === 'capacity') leases.current.delete(key);
      }
    }
    const inFlight: string[] = [];
    const settled: string[] = [];
    for (const [key, lease] of leases.current) {
      if (lease.read) settled.push(key);
      else inFlight.push(key);
    }
    const plan = planWaveformLeases({
      candidates: candidates.map(candidate => ({ key: readKey(candidate.entry), selected: candidate.selected })),
      inFlight,
      settled,
      failed: [...failures.current],
    });
    for (const key of plan.abort) {
      // Abort releases the transport consumer even for a lease that already
      // settled; keeping it would pin the decoded buffer outside the viewport.
      leases.current.get(key)?.controller.abort();
      leases.current.delete(key);
    }
    for (const key of plan.start) {
      const entry = candidates.find(candidate => readKey(candidate.entry) === key)?.entry;
      if (!entry) continue;
      const controller = new AbortController();
      const lease: WaveformLease = { controller };
      leases.current.set(key, lease);
      const settle = (read: TimelineWaveformRead) => {
        if (controller.signal.aborted || leases.current.get(key) !== lease) return;
        lease.read = read;
        if (read.status === 'unavailable') {
          failures.current.add(key);
          if (failures.current.size > MAX_FAILED_WAVEFORM_KEYS) {
            const oldest = failures.current.values().next().value;
            if (oldest) failures.current.delete(oldest);
          }
        }
        admit(value => value + 1);
      };
      const accept = (samples: EditorAudioClipSamples | null) => settle(samples
        ? { status: 'ready', samples }
        // Aborted reads are filtered by settle(); a resolved null here means the
        // clip has no resolvable source, so it is a real unavailable state.
        : { status: 'unavailable', samples: null });
      const reject = (error: unknown) => settle(error instanceof AudioSourceCapacityError
        ? { status: 'source-capacity', samples: null }
        : isAudioWorkingSetCapacityError(error)
          ? { status: 'capacity', samples: null }
          : { status: 'unavailable', samples: null });
      void owner.readEditorClip(snapshot, entry, controller.signal, entry.id === clip?.id ? 'selected' : 'waveform')
        .then(accept, reject);
    }
  }, [keys, admitted, admit, enabled, instance, shotId]);

  const waveform = (entry: AudioClip): TimelineWaveformRead | undefined => {
    if (!enabled || !candidateIds.has(entry.id)) return undefined;
    const key = readKey(entry);
    return leases.current.get(key)?.read ??
      (failures.current.has(key) ? { status: 'unavailable', samples: null } : undefined);
  };
  const auditionCandidate = (window: EditorAuditionWindow, rows: readonly { source: AudioClip; candidate: AudioClip }[]) => {
    stopCandidateAudition();
    const owner = transport.current;
    if (!enabled || !owner) return false;
    const entries = rows.flatMap(({ source, candidate }) => {
      const lease = waveform(source);
      return lease?.status === 'ready' ? [{ samples: lease.samples, clip: candidate }] : [];
    });
    if (!entries.length) return false;
    const controller = new AbortController();
    candidateAudition.current = controller;
    void owner.auditionEditorWindow(entries, window, controller.signal).catch(() => undefined);
    return true;
  };
  const selected = clip ? waveform(clip) : undefined;
  // Scrub read-ahead reuses the already bounded waveform leases. No mouse
  // move starts a decoder; all available nearby clips share one short clock.
  const stopScrubAudition = () => {
    if (selected?.status === 'ready') selected.samples.stop();
    stopCandidateAudition();
  };
  const auditionScrub = (position: number, durationMs: number) => {
    stopScrubAudition();
    const window = { startMs: position, endMs: Math.min(durationMs, position + 120) };
    if (window.endMs <= window.startMs) return;
    const rows = candidates.flatMap(({ entry }) => {
      const ready = waveform(entry);
      return !entry.muted && entry.volume > 0 && entry.startMs < window.endMs && window.startMs < entry.endMs &&
        ready?.status === 'ready' && ready.samples.scheduleCandidate ? [{ source: entry, candidate: entry }] : [];
    });
    if (rows.length) auditionCandidate(window, rows);
    // Preserve the original selected-clip path if its existing provider
    // does not implement the optional same-clock scheduling operation.
    else if (selected?.status === 'ready') void selected.samples.audition(position).catch(() => undefined);
  };
  return {
    waveform,
    auditionScrub,
    stopScrubAudition,
    auditionCandidate,
    stopCandidateAudition,
    samples: selected?.status === 'ready' ? selected.samples : null,
    status: selected?.status ?? null,
    leaseCount: leases.current.size,
  };
}
