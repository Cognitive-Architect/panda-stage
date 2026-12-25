import type { Project } from '../../domain';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import { DialogueService } from '../../domain/services/DialogueService';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { applyMouthPoseDraft, selectMouthPoseGeneration } from '../../domain/services/mouthPoses';
import { planScriptLineVoiceRevision, type ScriptLineVoiceRevisionInput, type ScriptLineVoiceMode } from '../../domain/scene/scriptLineVoiceRevision';
import { readClipOnset } from '../features/dialogue/clipOnset';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { verifyCurrentAudioPins } from './desktopAutomationDialogueSplice';

type NativeAudio = Pick<PandaStageBridge['assets'], 'readAudio' | 'analyzeMouthPoses' | 'cancelMouthPoseAnalysis' | 'analyzeDialogueSilence'>;
export type ScriptLineSubtitleOpening = 'keep' | 'onset';

/** Both human and Agent audition/adoption use the same native read, analysis,
 * formal Dialogue transaction and explicit mode. Candidate work stays read-only. */
export async function prepareScriptLineVoiceCandidate(snapshot: EditorProjectSnapshot, input: ScriptLineVoiceRevisionInput,
  mode: ScriptLineVoiceMode, subtitleOpening: ScriptLineSubtitleOpening, api: NativeAudio, live: () => boolean, requestId: string) {
  if (!live()) throw new Error('工程已变化，请重新预览改稿影响。');
  const plan = planScriptLineVoiceRevision(snapshot.project, input);
  const choice = plan.choices.find(row => row.mode === mode);
  if (!choice?.project) throw new Error(choice?.blockers.join('；') || '未选择可用换录方案。');
  const originalShot = snapshot.project.shots.find(row => row.id === input.shotId)!;
  // Every managed recording that the accepted native plan retimes must
  // still match its source bytes, whether or not its line has generated poses.
  const linkedAssets = (choice.borrowTail?.movedAudioClipIds ?? []).map(id => {
    const clip = originalShot.audioClips.find(row => row.id === id);
    if (!clip) throw new Error('找不到需顺延的原录音。');
    return clip.assetId;
  });
  const pins = [...new Set([plan.oldAssetId, plan.assetId, ...linkedAssets, ...choice.soundChanges.map(row => row.assetId)])].flatMap(id => id ? [{ assetId: id,
    sha256: snapshot.project.assets.find(row => row.id === id)?.sha256 }] : []);
  await verifyCurrentAudioPins(snapshot, pins, api, live);
  let candidate = choice.project;
  const shot = candidate.shots.find(row => row.id === input.shotId)!;
  const line = shot.dialogues.find(row => row.id === input.dialogueId)!;
  const clip = shot.audioClips.find(row => row.id === line.audioClipId)!;
  const asset = candidate.assets.find(row => row.id === clip.assetId);
  if (asset?.kind !== 'audio') throw new Error('找不到核对过的新录音。');
  let subtitleStartMs = choice.subtitleTiming.startMs;
  if (subtitleOpening === 'onset') {
    const onset = await readClipOnset(snapshot.projectRoot, asset, clip, api);
    if (!live()) throw new Error('工程已变化，请重新预览。');
    if (!onset || onset.shotTimeMs >= choice.subtitleTiming.endMs) throw new Error('未找到有效开口点，保留旧字幕开头或先手调。');
    subtitleStartMs = onset.shotTimeMs;
    candidate = new DialogueService().update(candidate, { shotId: input.shotId, dialogueId: input.dialogueId,
      subtitleWindow: { startMs: subtitleStartMs, endMs: choice.subtitleTiming.endMs } });
  }
  let mouthPoseCount = 0;
  if (plan.mouth === 'analyze') {
    const speaker = resolveDialogueSpeakerLayer(shot, line);
    if (!speaker) throw new Error('说话实例已失效。');
    const requested = { shotId: input.shotId, dialogueId: input.dialogueId, layerId: speaker.id,
      startMs: clip.startMs, endMs: clip.endMs };
    const source = selectMouthPoseGeneration(candidate, requested);
    const selection = { ...requested, ...source.audio };
    const analyzed = await api.analyzeMouthPoses({ projectRoot: snapshot.projectRoot, assetId: source.asset.id,
      sha256: source.sha256, requestId, sourceStartMs: source.sourceStartMs, durationMs: source.audio.endMs - source.audio.startMs });
    if (!live()) throw new Error('工程或选择已变化，未采纳新录音。');
    if (!analyzed?.length) throw new Error('新录音口型分析不可用，保留旧录音和手修。');
    const segments = analyzed.map(row => ({ category: row.category, startMs: source.audio.startMs + row.startMs,
      endMs: source.audio.startMs + row.endMs })).filter(row => row.endMs > row.startMs);
    candidate = applyMouthPoseDraft(candidate, selection, segments, () => crypto.randomUUID());
    mouthPoseCount = candidate.shots.find(row => row.id === input.shotId)!.timelineEvents.filter(row => row.type === 'mouth-pose' && row.origin === 'generated' && row.dialogueId === input.dialogueId).length;
  }
  // The Main analyzer works on a private verified copy. Its completion alone
  // cannot prove either original source path still has the accepted bytes.
  await verifyCurrentAudioPins(snapshot, pins, api, live);
  if (!live()) throw new Error('工程已变化，未采纳新录音。');
  return { project: candidate, receipt: { shotId: plan.shotId, dialogueId: plan.dialogueId, target: plan.target, mode, assetId: plan.assetId,
    recordingTiming: choice.recordingTiming, dialogueTiming: choice.dialogueTiming,
    subtitleTiming: { startMs: subtitleStartMs, endMs: choice.subtitleTiming.endMs },
    borrowTail: choice.borrowTail, extension: choice.extension, soundChanges: choice.soundChanges, unassociatedSounds: plan.unassociatedSounds, mouth: plan.mouth, mouthPoseCount } };
}

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.script-line.voice.preview' | 'dialogue.script-line.voice.apply' }>;
export async function executeDesktopScriptLineVoiceRevision(request: DesktopAutomationRendererRequest, command: Command,
  api: NativeAudio, allowed: () => boolean, preview: (project: Project, shotId: string, range: 'shot', geometry: { width: number; height: number; fit: 'contain'; startTimeMs: number }) => boolean): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if (!snapshot || command.session.sessionId !== request.sessionId || command.session.instanceId !== instance || command.session.projectId !== snapshot.project.id)
    return { ok: false, code: 'STALE_SESSION', message: '工程会话已改变。' };
  if (command.expectedRevision !== snapshot.revision || snapshot.project.shots.find(row => row.id === command.shotId)?.dialogues.find(row => row.id === command.dialogueId)?.text !== command.expectedCurrentText)
    return { ok: false, code: 'REVISION_CONFLICT', message: '改稿句或工程修订已改变。' };
  const live = () => allowed() && Date.now() < request.deadlineMs && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance;
  const requestId = crypto.randomUUID();
  const timer = setTimeout(() => { void api.cancelMouthPoseAnalysis(requestId).catch(() => undefined); }, Math.max(0, request.deadlineMs - Date.now()));
  try {
    editorProjectStore.assertProjectOperationIdle();
    const prepared = await prepareScriptLineVoiceCandidate(snapshot, command, command.mode, command.subtitleOpening, api, live, requestId);
    if (!live()) return { ok: false, code: 'REVISION_CONFLICT', message: '分析后工程已改变，未写入。' };
    if (command.name === 'dialogue.script-line.voice.preview') {
      const project = preserveShotTakes(snapshot.project, prepared.project);
      if (!preview(project, command.shotId, 'shot', { width: project.width, height: project.height, fit: 'contain',
        startTimeMs: Math.max(0, prepared.receipt.recordingTiming.startMs - 250) })) return { ok: false, code: 'UNAVAILABLE', message: '关闭占用中的预览再试。' };
      return { ok: true, data: { ...prepared.receipt, changed: false, revision: snapshot.revision } };
    }
    editorProjectStore.updateProject(prepared.project, '采纳单句改稿及录音');
    const after = editorProjectStore.getSnapshot()!;
    return { ok: true, data: { ...prepared.receipt, changed: after.revision !== snapshot.revision, revision: after.revision } };
  } catch (error) { return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '新录音未应用。' }; }
  finally { clearTimeout(timer); }
}
