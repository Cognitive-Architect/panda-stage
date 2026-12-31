import { useEffect, useState } from 'react';
import type { AudioClip } from '../../../domain';
import { useTimelineAudio } from './useTimelineAudio';

// Gain, mute and display name can change without invalidating an authored timing.
export function impactClipTiming(clip: AudioClip) {
  return [clip.id, clip.assetId, clip.role, clip.startMs, clip.endMs, clip.offsetMs, clip.syncPointSourceMs];
}

export function useImpactAudition(shotId: string, clip: AudioClip, enabled: boolean, point: number | null) {
  const { samples, status } = useTimelineAudio(shotId, clip, enabled);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const canPlay = !!samples && !clip.muted && !!clip.volume && point !== null;
  const end = clip.offsetMs + clip.endMs - clip.startMs;

  useEffect(() => {
    if (!enabled || !samples || !playing || !canPlay || point === null) return;
    let active = true;
    const from = Math.max(clip.offsetMs, point - 120);
    const to = Math.min(end, point + 280);
    void samples.audition(clip.startMs + from - clip.offsetMs, to - from).catch(() => {
      if (active) {
        setPlaying(false);
        setFailed(true);
      }
    });
    return () => { active = false; samples.stop(); };
  }, [enabled, samples, playing, canPlay, point, end, clip.offsetMs, clip.startMs]);

  const message = status === 'source-capacity' ? '音频超过 64 MiB，无法试听。'
    : status === 'capacity' ? '试听空间不足，请关闭其他试听后重试。'
    : status === 'unavailable' ? '无法读取声音，请检查音源后重试。'
    : failed ? '播放失败，请检查音频设备后重试。' : null;
  const toggle = () => { setFailed(false); setPlaying(!playing); };
  return { samples, playing, canPlay, message, toggle, stop: () => setPlaying(false) };
}
