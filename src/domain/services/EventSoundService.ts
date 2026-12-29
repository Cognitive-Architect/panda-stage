import { EventSoundSchema, type EventSound } from '../models/eventSound';
export type { EventSound } from '../models/eventSound';
import type { Project } from '../models';
import { recordingPermission } from '../models/eventSound';
export { recordingPermission } from '../models/eventSound';
import { effectDriverTime } from '../models/effectCue';
import { assertShotEditable } from '../models/shotFinal';
import { AudioClipService } from './AudioClipService';
import { bindEffectCue, setAudioClipSyncPoint } from './EffectCueService';
import type { OccurrenceSoundAuditionPlan } from './EditorialCueRetimeService';

export function requireRecording(project: Project, assetId: string, version: string) {
  const asset = project.assets.find(row => row.id === assetId);
  if (asset?.kind !== 'audio' || !asset.sha256 || asset.sha256 !== version || !asset.durationMs)
    throw Error('原录音版本已变或缺少时长，请重新选段。');
  if (recordingPermission(project, asset) === 'restricted') throw Error('此版录音已限制在本工程使用。');
  return asset;
}

export function planEventSound(project: Project, shotId: string, input: EventSound) {
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) throw Error('请先选择镜头。');
  const { target, assetId, version, range, sourceMs, offsetMs, mode } = EventSoundSchema.parse(input);
  const asset = requireRecording(project, assetId, version);
  const eventMs = target.kind === 'point' ? target.timeMs : effectDriverTime(shot, target);
  if (eventMs === undefined || eventMs > shot.durationMs) throw Error('画面事件已失联，请重新指定。');
  if (range.startMs > sourceMs || sourceMs >= range.endMs || range.endMs > asset.durationMs!)
    throw Error('请在核过的原录音选段内标响点。');
  const startMs = eventMs + offsetMs - (sourceMs - range.startMs);
  const endMs = startMs + range.endMs - range.startMs;
  if (startMs < 0 || endMs > shot.durationMs) throw Error('前奏或尾声超出本镜，请缩短选段或调整响点。');
  let next = new AudioClipService().create(project, {
    shotId, assetId, role: 'sfx', startMs, endMs, offsetMs: range.startMs,
  });
  const id = next.shots.find(row => row.id === shotId)!.audioClips.at(-1)!.id;
  next = setAudioClipSyncPoint(next, shotId, id, sourceMs);
  if (target.kind !== 'point') {
    next = bindEffectCue(next, shotId, {
      driver: target, name: asset.name, layerIds: [], eventIds: [], audioClipIds: [id],
      ...(mode === 'fixed' ? { lockedAudioClipIds: [id] } : {}), audioSyncOffsets: [{ clipId: id, offsetMs }],
    }).project;
  }
  const window = { startMs: Math.max(0, Math.min(startMs, eventMs) - 400),
    endMs: Math.min(shot.durationMs, Math.max(endMs, eventMs) + 400) };
  const audition: OccurrenceSoundAuditionPlan = { kind: 'shot-audio', initialTakeId: 'proposed', window,
    reason: '同一画面', variants: [{ id: 'original', label: '原混音', project }, { id: 'proposed', label: '候选', project: next }] };
  const receipt = { shotId, clipId: id, assetId, version, range, startMs, endMs, eventMs, sourceMs,
    impactMs: startMs + sourceMs - range.startMs, offsetMs, target, mode: target.kind === 'point' ? 'fixed' : mode };
  return { project: next, receipt, audition };
}
