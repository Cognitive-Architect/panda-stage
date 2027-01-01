import type { Shot } from '../../../domain/models';
import { recordingPermission } from '../../../domain/models/eventSound';
import { recordingSpeechSteps } from '../../../domain/scene/episodePerformance';
import { resolveDialogueSpeakerLayer } from '../../../domain/selectors/dialogue-speaker';
import type { RecordingSteps } from '../../../domain/services/DialogueService';
import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';
import { MAX_MOUTH_POSE_ANALYSIS_MS } from '../../../shared/mouth-pose-analysis-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

/** Use the same hash-pinned full-source grid as explicit conversion; no work for legacy dialogue. */
export function prepareRecordingSteps(snapshot: EditorProjectSnapshot, shot: Shot | undefined, dialogueId: string,
  assetId: string, api: Pick<PandaStageBridge['assets'], 'analyzeMouthPoses'>): Promise<RecordingSteps> | undefined {
  const line = shot?.dialogues.find(d => d.id === dialogueId);
  if (!shot || !line?.speechSteps || shot.audioClips.some(c => c.id === line.audioClipId && c.assetId === assetId)) return;
  if (resolveDialogueSpeakerLayer(shot, line)?.locked) throw Error('说话实例已锁定，保留原口型和配音。');
  const asset = snapshot.project.assets.find(a => a.id === assetId);
  if (asset?.kind !== 'audio' || !asset.durationMs || !asset.sha256 ||
      recordingPermission(snapshot.project, asset) === 'restricted') throw Error('请检查录音版本、时长和使用许可。');
  const { sha256, durationMs } = asset;
  if (durationMs > MAX_MOUTH_POSE_ANALYSIS_MS) throw Error('阶梯口型需要不超过 120 秒的录音原件，请先另存短句。');
  return api.analyzeMouthPoses({ projectRoot: snapshot.projectRoot, assetId, sha256, requestId: crypto.randomUUID(),
    sourceStartMs: 0, durationMs, mode: 'energy' }).then(segments => {
    const steps = recordingSpeechSteps(segments, durationMs);
    if (!steps) throw Error('未能完整分析新录音，保留原口型和配音。');
    return { kind: 'recording' as const, sha256, steps };
  });
}
