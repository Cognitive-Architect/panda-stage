import type { AudioClip, Project } from '../../../domain';
import { effectDriverTime } from '../../../domain/models/effectCue';
import { AudioClipService, ImpactTrimConflict } from '../../../domain/services/AudioClipService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button, useConfirmDialog } from '../../ui';
import { impactClipTiming, useImpactAudition } from './useImpactAudition';

function OriginalSound({ shotId, clip }: { shotId: string; clip: AudioClip }) {
  const { playing, canPlay, message, toggle } = useImpactAudition(shotId, clip, true, clip.syncPointSourceMs ?? clip.offsetMs);
  return <>
    <Button type="button" variant="secondary" disabled={!canPlay} onClick={toggle}>
      {playing ? '停止试听' : '试听原版'}
    </Button>
    {message && <span role="status">{message}</span>}
  </>;
}

function trimContext(project: Project, shotId: string, clipId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const clip = shot?.audioClips.find(row => row.id === clipId);
  if (!shot || !clip) return null;
  const asset = project.assets.find(row => row.id === clip.assetId);
  const cue = shot.effectCues?.find(row => row.audioClipIds.includes(clipId));
  return JSON.stringify([shot.durationMs, impactClipTiming(clip), asset?.sha256,
    cue?.id, cue?.driver, cue && effectDriverTime(shot, cue.driver),
    cue?.lockedAudioClipIds?.includes(clipId), cue?.audioSyncOffsets?.find(row => row.clipId === clipId)?.offsetMs]);
}

export function useImpactTrim(shotId: string, clip: AudioClip, onError: (message: string) => void) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const resolveTrim = async (conflict: ImpactTrimConflict) => {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) return;
    const instance = editorProjectStore.getProjectInstanceId();
    const target = trimContext(snapshot.project, shotId, clip.id);
    if (!target) return onError('声音已移除，请重新选择。');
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
      const current = editorProjectStore.getSnapshot();
      if (!current || editorProjectStore.getProjectInstanceId() !== instance ||
          trimContext(current.project, shotId, clip.id) !== target) {
        throw new Error('声音或关联动作已变化，请重新核对响点后裁切。');
      }
      editorProjectStore.editProject(project => new AudioClipService().trimImpact(project, {
        shotId, clipId: clip.id, replacementMs, offsetMs: conflict.offsetMs, durationMs: conflict.durationMs,
      }), '重选响点并裁切');
    } catch (error) {
      onError(error instanceof Error ? error.message : '裁切失败，保留原版。');
    }
  };
  return { resolveTrim, confirmDialog };
}
