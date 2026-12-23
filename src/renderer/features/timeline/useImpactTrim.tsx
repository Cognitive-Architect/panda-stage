import { useState } from 'react';
import type { AudioClip } from '../../../domain';
import { AudioClipService, ImpactTrimConflict } from '../../../domain/services/AudioClipService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button, useConfirmDialog } from '../../ui';
import { useTimelineAudio } from './useTimelineAudio';

function OriginalSound({ shotId, clip }: { shotId: string; clip: AudioClip }) {
  const { samples } = useTimelineAudio(shotId, clip, true);
  const [playing, setPlaying] = useState(false);
  return <Button type="button" variant="secondary" disabled={!samples || clip.muted || !clip.volume} onClick={() => {
    if (playing) samples?.stop();
    else {
      const start = Math.max(clip.startMs, clip.startMs + (clip.syncPointSourceMs ?? clip.offsetMs) - clip.offsetMs - 120);
      void samples?.audition(start, 400).catch(() => setPlaying(false));
    }
    setPlaying(!playing);
  }}>{playing ? '停止试听' : '试听原版'}</Button>;
}

export function useImpactTrim(shotId: string, clip: AudioClip, onError: (message: string) => void) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const resolveTrim = async (conflict: ImpactTrimConflict) => {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) return;
    let replacementMs = conflict.offsetMs;
    const last = conflict.offsetMs + conflict.durationMs - 1;
    const confirmed = await requestConfirm({
      title: '裁切会移除原响点 ' + clip.syncPointSourceMs + ' ms',
      description: <>
        <OriginalSound shotId={shotId} clip={clip} />
        <label>新响点（ms）<input type="number" min={conflict.offsetMs} max={last}
          defaultValue={replacementMs} onChange={event => { replacementMs = event.target.valueAsNumber; }} /></label>
      </>,
      confirmLabel: '重选并裁切',
    });
    if (!confirmed) return;
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新裁切。');
      editorProjectStore.editProject(project => new AudioClipService().trimImpact(project, {
        shotId, clipId: clip.id, replacementMs, offsetMs: conflict.offsetMs, durationMs: conflict.durationMs,
      }), '重选响点并裁切');
    } catch (error) {
      onError(error instanceof Error ? error.message : '裁切失败，保留原版。');
    }
  };
  return { resolveTrim, confirmDialog };
}
