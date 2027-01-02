import type { Shot } from '../../../domain/models';
import { recordingPermission } from '../../../domain/models/eventSound';
import { resolveDialogueSpeakerLayer } from '../../../domain/selectors/dialogue-speaker';
import type { RecordingSteps } from '../../../domain/services/DialogueService';
import {
  DEFAULT_MOUTH_POSE_MODE,
  MouthAnalysisUnavailableError,
  buildUnifiedRecordingSpeechSteps,
  resolveMouthAnalysisWithFallback,
  type MouthPoseRuleMode,
} from '../../../domain/services/MouthPoseRuleService';
import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';
import { MAX_MOUTH_POSE_ANALYSIS_MS } from '../../../shared/mouth-pose-analysis-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

/** Use the same hash-pinned full-source unified rule as initial voicing; legacy lines may request a read-only comparison. */
export function prepareRecordingSteps(snapshot: EditorProjectSnapshot, shot: Shot | undefined, dialogueId: string,
  assetId: string, api: Pick<PandaStageBridge['assets'], 'analyzeMouthPoses'>,
  requestedMode?: MouthPoseRuleMode, energyLevels?: readonly { timeMs: number; level: number }[]): Promise<RecordingSteps> | undefined {
  const line = shot?.dialogues.find(d => d.id === dialogueId);
  if (!shot || !line || (!line.speechSteps && !requestedMode)) return;
  const pending = line.speechSteps?.kind === 'temporary' && line.speechSteps.reason === 'analysis-unavailable';
  if (!pending && shot.audioClips.some(c => c.id === line.audioClipId && c.assetId === assetId)) return;
  if (resolveDialogueSpeakerLayer(shot, line)?.locked) throw Error('说话实例已锁定，保留原口型和配音。');
  const asset = snapshot.project.assets.find(a => a.id === assetId);
  if (asset?.kind !== 'audio' || !asset.durationMs || !asset.sha256 ||
      recordingPermission(snapshot.project, asset) === 'restricted') throw Error('请检查录音版本、时长和使用许可。');
  const { sha256, durationMs } = asset;
  if (durationMs > MAX_MOUTH_POSE_ANALYSIS_MS) throw Error('阶梯口型需要不超过 120 秒的录音原件，请先另存短句。');
  const primaryMode: MouthPoseRuleMode = requestedMode ??
    (line.speechSteps?.kind === 'recording' ? line.speechSteps.mode : undefined) ?? DEFAULT_MOUTH_POSE_MODE;
  if (energyLevels && primaryMode !== 'acoustic') {
    const prepared = buildUnifiedRecordingSpeechSteps({ sha256, durationMs, energyLevels, mode: primaryMode });
    if (prepared) return Promise.resolve(prepared);
  }
  return resolveMouthAnalysisWithFallback(primaryMode, (mode) =>
    api.analyzeMouthPoses({
      projectRoot: snapshot.projectRoot,
      assetId,
      sha256,
      requestId: crypto.randomUUID(),
      sourceStartMs: 0,
      durationMs,
      mode,
    }),
  ).then(result => {
    if (!result.ok) {
      throw new MouthAnalysisUnavailableError('未能完整分析新录音，保留原口型和配音。', result.attemptedModes);
    }
    const steps = buildUnifiedRecordingSpeechSteps({
      sha256,
      durationMs,
      segments: result.segments,
      mode: result.modeUsed,
      ruleVersion: result.ruleVersion,
    });
    if (!steps) {
      throw new MouthAnalysisUnavailableError('未能完整分析新录音，保留原口型和配音。', result.attemptedModes);
    }
    return steps;
  });
}
