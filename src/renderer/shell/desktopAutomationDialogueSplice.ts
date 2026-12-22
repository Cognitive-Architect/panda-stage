import type { Project } from '../../domain/models';
import { applyDialogueVoiceSplice, planDialogueVoiceSplice, revertDialogueVoiceSplice, spliceMouthSpeaker,
  type DialogueVoiceSpliceInput, type DialogueVoiceSpliceMode } from '../../domain/services/DialogueVoiceSplice';
import { applyMouthPoseDraft, selectMouthPoseGeneration } from '../../domain/services/mouthPoses';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { dialogueReceipt } from './desktopAutomationAudio';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.voice.splice.analyze' }>;

export async function analyzeDesktopDialogueSplice(request: DesktopAutomationRendererRequest, command: Command,
  api: Pick<PandaStageBridge['assets'], 'analyzeMouthPoses' | 'cancelMouthPoseAnalysis'>,
  allowed: () => boolean,
): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const { session, shotId, dialogueId } = command;
  const instance = editorProjectStore.getProjectInstanceId();
  if (!snapshot || session.sessionId !== request.sessionId || session.instanceId !== instance || session.projectId !== snapshot.project.id)
    return { ok: false, code: 'STALE_SESSION', message: '当前工程会话已改变。' };
  if (snapshot.revision !== command.expectedRevision)
    return { ok: false, code: 'REVISION_CONFLICT', message: '先读取当前工程修订。' };
  const live = () => editorProjectStore.getSnapshot() === snapshot &&
    editorProjectStore.getProjectInstanceId() === instance && allowed() && Date.now() < request.deadlineMs;
  if (!live()) return { ok: false, code: 'UNAVAILABLE', message: '当前不便读取替录。' };
  const shot = snapshot.project.shots.find(row => row.id === shotId);
  const line = shot?.dialogues.find(row => row.id === dialogueId);
  const patch = line?.voiceSplice;
  const replacement = patch?.clips.find(row => row.id === patch.replacementClipId);
  const speaker = shot && line ? spliceMouthSpeaker(shot, line) : undefined;
  if (!shot || !line || !replacement || !speaker || speaker.locked)
    return { ok: false, code: 'INVALID_REQUEST', message: '需要可编辑说话实例及可用的替录，不会给画外音自动加口型。' };
  const requestId = crypto.randomUUID();
  const timer = setTimeout(() => { void api.cancelMouthPoseAnalysis(requestId).catch(() => undefined); },
    Math.max(0, request.deadlineMs - Date.now()));
  try {
    const requested = { shotId, dialogueId, layerId: speaker.id, startMs: replacement.startMs, endMs: replacement.endMs };
    const source = selectMouthPoseGeneration(snapshot.project, requested);
    const selection = { ...requested, ...source.audio };
    const analyzed = await api.analyzeMouthPoses({ projectRoot: snapshot.projectRoot, assetId: source.asset.id,
      sha256: source.sha256, requestId, sourceStartMs: source.sourceStartMs, durationMs: source.audio.endMs - source.audio.startMs });
    if (!live()) return { ok: false, code: 'REVISION_CONFLICT', message: '分析后工程或权限有变化，没有写入口型。' };
    if (!analyzed?.length) return { ok: false, code: 'UNAVAILABLE', message: '没有可核验的发音分析。' };
    const segments = analyzed.map(row => ({ category: row.category,
      startMs: source.audio.startMs + row.startMs, endMs: source.audio.startMs + row.endMs })).filter(row => row.endMs > row.startMs);
    if (command.apply) {
      const next = applyMouthPoseDraft(snapshot.project, selection, segments, () => crypto.randomUUID());
      editorProjectStore.updateProject(next, '按替录重算局部口型');
    }
    return { ok: true, data: { operation: 'local-waveform-mouth-pose', applied: Boolean(command.apply),
      shotId, dialogueId, revision: editorProjectStore.getSnapshot()?.revision ?? snapshot.revision,
      sourceAssetId: source.asset.id, sourceHash: source.sha256, startMs: selection.startMs, endMs: selection.endMs,
      segmentCount: segments.length, segments: segments.slice(0, 128), segmentsTruncated: segments.length > 128 } };
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '替录分析失败。' };
  } finally {
    clearTimeout(timer);
  }
}

type Operation =
  | { kind: 'apply'; input: DialogueVoiceSpliceInput; mode: DialogueVoiceSpliceMode }
  | { kind: 'restore'; shotId: string; dialogueId: string }
  | { kind: 'original'; shotId: string; dialogueId: string };
type NativeAudioReader = Pick<PandaStageBridge['assets'], 'readAudio'>;

/** Check only named pinned recording bytes through the formal Main reader. */
export async function verifyCurrentAudioPins(snapshot: EditorProjectSnapshot,
  pins: readonly { assetId: string; sha256?: string }[], media: NativeAudioReader, live: () => boolean) {
  const distinct = [...new Map(pins.map(row => [JSON.stringify([row.assetId, row.sha256]), row])).values()];
  for (const pin of distinct) {
    if (!live()) throw new Error('工程或会话已经改变。');
    const row = snapshot.project.assets.find(asset => asset.id === pin.assetId);
    if (!pin.sha256 || row?.kind !== 'audio' || row.sha256 !== pin.sha256) throw new Error('录音版本不符，不改写工程。');
    editorProjectStore.assertAssetNotDeleting(pin.assetId);
    const verified = await media.readAudio({ projectRoot: snapshot.projectRoot, assetId: pin.assetId, sha256: pin.sha256 });
    if (!verified.ok || verified.assetId !== pin.assetId) throw new Error(`录音“${row.name}”已缺失、变动或无法核验，不改写工程。`);
  }
  if (!live()) throw new Error('素材核验后工程已改变，不改写工程。');
  for (const pin of distinct) editorProjectStore.assertAssetNotDeleting(pin.assetId);
}

/** Shared physical-media gate for GUI and Agent. Official Main reader checks
 * project path, exact current asset UUID/hash, bytes, signature and stability. */
export async function prepareVerifiedDialogueSplice(snapshot: EditorProjectSnapshot, operation: Operation,
  media: NativeAudioReader, allowed: () => boolean): Promise<Project> {
  const live = () => allowed() && editorProjectStore.getSnapshot() === snapshot;
  if (!live()) throw new Error('工程或会话已经改变。');
  const operationTarget = operation.kind === 'apply' ? operation.input : operation;
  const shot = snapshot.project.shots.find(row => row.id === operationTarget.shotId);
  const dialogue = shot?.dialogues.find(row => row.id === operationTarget.dialogueId);
  const receipt = dialogue?.voiceSplice;
  const source = shot?.audioClips.find(clip => clip.id === dialogue?.audioClipId);
  const plan = operation.kind === 'apply' ? planDialogueVoiceSplice(snapshot.project, operation.input) : undefined;
  const pins: { assetId: string; sha256?: string }[] = plan
    ? [{ assetId: plan.source.id, sha256: plan.source.sha256 }, { assetId: plan.replacement.id, sha256: plan.replacement.sha256 }]
    : receipt ? [{ assetId: receipt.original.assetId, sha256: receipt.sourceHash }, ...receipt.clips.map(clip => ({
        assetId: clip.assetId, sha256: clip.id === receipt.replacementClipId ? receipt.replacementHash : receipt.sourceHash,
      }))]
      : operation.kind === 'original' && source ? [{ assetId: source.assetId,
        sha256: snapshot.project.assets.find(row => row.id === source.assetId)?.sha256 }] : [];
  if (!pins.length) throw new Error('找不到原录音或局部换录。');
  await verifyCurrentAudioPins(snapshot, pins, media, live);
  if (operation.kind === 'apply') return applyDialogueVoiceSplice(snapshot.project, operation.input, operation.mode);
  if (operation.kind === 'restore' || receipt) return revertDialogueVoiceSplice(snapshot.project, operation.shotId, operation.dialogueId);
  return snapshot.project;
}

type EditOrPreview = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.edit' | 'dialogue.voice.splice.preview' }>;

export async function executeDesktopDialogueSplice(request: DesktopAutomationRendererRequest, command: EditOrPreview,
  media: NativeAudioReader, allowed: () => boolean,
  preview: (project: Project, shotId: string, range?: 'shot') => boolean): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const { session, shotId, dialogueId } = command;
  const instance = editorProjectStore.getProjectInstanceId();
  if (!snapshot || session.sessionId !== request.sessionId || instance !== session.instanceId || snapshot.project.id !== session.projectId)
    return { ok: false, code: 'STALE_SESSION', message: '工程会话已改变。' };
  if (snapshot.revision !== command.expectedRevision)
    return { ok: false, code: 'REVISION_CONFLICT', message: '工程修订已改变，先重新检查两版。' };
  const live = () => allowed() && Date.now() < request.deadlineMs && editorProjectStore.getProjectInstanceId() === instance &&
    editorProjectStore.getSnapshot() === snapshot;
  const edit = command.name === 'dialogue.voice.splice.preview' ? { kind: 'voice.splice' as const, ...command } : command.edit;
  try {
    if (edit.kind !== 'voice.splice' && edit.kind !== 'voice.splice.restore') throw new Error('无效的局部换录动作。');
    const operation = edit.kind === 'voice.splice' ? { kind: 'apply' as const,
      input: { shotId, dialogueId, ...edit.selection }, mode: edit.mode } : { kind: 'restore' as const, shotId, dialogueId };
    const draft = await prepareVerifiedDialogueSplice(snapshot, operation, media, live);
    if (!live()) return { ok: false, code: 'REVISION_CONFLICT', message: '核验后工程已改变，未应用。' };
    if (command.name === 'dialogue.voice.splice.preview') {
      if (!preview(draft, shotId, 'shot')) return { ok: false, code: 'UNAVAILABLE', message: '关闭占用中的预览再试。' };
      return { ok: true, data: { mode: command.mode, audition: 'native-shot-preview', revision: snapshot.revision, applied: false } };
    }
    editorProjectStore.updateProject(draft, edit.kind === 'voice.splice' ? '采用局部换录' : '撤回局部换录');
    const installed = editorProjectStore.getSnapshot()!;
    const shot = installed.project.shots.find(row => row.id === shotId)!;
    const line = shot.dialogues.find(row => row.id === dialogueId)!;
    return { ok: true, data: { shotId, revision: installed.revision, ...dialogueReceipt(line, shot.audioClips) } };
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '局部换录失败。' };
  }
}
