import { useLayoutEffect, useRef, useState } from 'react';
import type { AudioClip } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { ProductPreviewAudioTransport, type EditorAudioClipSamples } from '../../shell/productPreviewAudio';
import { planWaveformLeases } from './waveformLeasePolicy';

const MAX_FAILED_WAVEFORM_KEYS = 32;

type WaveformRead = { samples: EditorAudioClipSamples | null; unavailable: boolean };
type WaveformLease = { controller: AbortController; read?: WaveformRead };

export function useTimelineAudio(shotId: string | null, clip: AudioClip | undefined, enabled: boolean,
  visible: readonly AudioClip[] = []) {
  const transport = useRef<ProductPreviewAudioTransport | null>(null);
  const leases = useRef(new Map<string, WaveformLease>());
  const failures = useRef(new Set<string>());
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
      entry.endMs - entry.startMs, selected ? entry.startMs : null, selected ? entry.volume : null]);
  };
  const keys = JSON.stringify(candidates.map(candidate => readKey(candidate.entry)));
  const candidateIds = new Set(candidates.map(candidate => candidate.entry.id));

  useLayoutEffect(() => {
    if (!enabled || instance === null || !shotId) return;
    const owner = new ProductPreviewAudioTransport();
    transport.current = owner;
    return () => {
      for (const lease of leases.current.values()) lease.controller.abort();
      leases.current.clear();
      failures.current.clear();
      transport.current = null;
      owner.dispose();
    };
  }, [enabled, instance, shotId]);

  useLayoutEffect(() => {
    const owner = transport.current;
    if (!owner || !snapshot) return;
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
      const accept = (samples: EditorAudioClipSamples | null) => {
        if (controller.signal.aborted || leases.current.get(key) !== lease) return;
        lease.read = { samples, unavailable: !samples };
        if (!samples) {
          failures.current.add(key);
          if (failures.current.size > MAX_FAILED_WAVEFORM_KEYS) {
            const oldest = failures.current.values().next().value;
            if (oldest) failures.current.delete(oldest);
          }
        }
        admit(value => value + 1);
      };
      void owner.readEditorClip(snapshot, entry, controller.signal, entry.id === clip?.id ? 'selected' : 'waveform')
        .then(accept, () => accept(null));
    }
  }, [keys, admitted, admit, enabled, instance, shotId]);

  const waveform = (entry: AudioClip): WaveformRead | undefined => {
    if (!enabled || !candidateIds.has(entry.id)) return undefined;
    const key = readKey(entry);
    return leases.current.get(key)?.read ?? (failures.current.has(key) ? { samples: null, unavailable: true } : undefined);
  };
  const selected = clip ? waveform(clip) : undefined;
  return { waveform, samples: selected?.samples ?? null, unavailable: selected?.unavailable ?? false,
    leaseCount: leases.current.size };
}
