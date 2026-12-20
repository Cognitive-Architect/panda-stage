import type { Project } from '../models/project';
import type { RehearsalRequiredCue } from '../../shared/desktop-automation-rehearsal-api';

/** Check explicit creative requirements, not inferred script intent or a visual quality judgement. */
export function rehearsalRequiredCues(project: Project, shotIds: readonly string[], required: readonly RehearsalRequiredCue[]) {
  const scope = new Set(shotIds);
  return required.map(item => {
    const shot = scope.has(item.shotId) && project.shots.find(row => row.id === item.shotId);
    if (!shot) return { required: item, error: '所需内容不属于本段排练。' } as const;
    if (item.kind === 'action') {
      const event = shot.timelineEvents.find(row => row.id === item.id && row.type === 'character-action');
      if (!event || event.type !== 'character-action' || event.weight === 0 || event.startMs >= Math.min(event.endMs, shot.durationMs)) {
        return { required: item, error: '必要动作不存在于本段正式时间轴。' } as const;
      }
      return { required: item, startMs: event.startMs, endMs: Math.min(event.endMs, shot.durationMs) };
    }
    const line = item.kind === 'dialogue' ? shot.dialogues.find(row => row.id === item.id) : undefined;
    // A retained multi-file splice needs evidence for each source. Until that
    // response is supported, do not count its first clip as full dialogue.
    if (line?.voiceSplice) return { required: item, error: '此对白是多段剪接；本次不能核验完整同期录音。' } as const;
    const clipId = item.kind === 'dialogue' ? line?.audioClipId : item.id;
    const clip = clipId && shot.audioClips.find(row => row.id === clipId &&
      row.role === (item.kind === 'dialogue' ? 'dialogue' : 'sfx'));
    const asset = clip && project.assets.find(row => row.id === clip.assetId);
    if (!clip || clip.muted || clip.volume <= 0 || !asset || asset.kind !== 'audio' || !asset.sha256 || !asset.durationMs) {
      return { required: item, error: item.kind === 'dialogue' ? '必要对白没有可核验的同期录音。' : '指定音效没有可核验的音源。' } as const;
    }
    const startMs = Math.max(clip.startMs, line?.startMs ?? 0);
    const endMs = Math.min(clip.endMs, clip.startMs + asset.durationMs - clip.offsetMs, line?.endMs ?? shot.durationMs, shot.durationMs);
    if (endMs <= startMs || line && (startMs > line.startMs || endMs < line.endMs)) {
      return { required: item, error: '必要录音没有覆盖所选表演时段。' } as const;
    }
    return { required: item, startMs, endMs, audio: { id: asset.id, sha256: asset.sha256 } };
  });
}
