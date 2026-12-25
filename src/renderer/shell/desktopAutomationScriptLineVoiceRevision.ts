import { resolveCompositionAudioClips, resolveCompositionDialogues } from '../../domain/composition-playback';
import type { OccurrenceSoundAuditionPlan } from '../../domain/services/EditorialCueRetimeService';
import type { EditorialPreviewGeometry } from '../features/shots/GenesisScriptContext';
import type { Project } from '../../domain';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import { DialogueService } from '../../domain/services/DialogueService';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { applyMouthPoseDraft, selectMouthPoseGeneration } from '../../domain/services/mouthPoses';
import { assertUnchangedVoiceParticleDependencies, planScriptLineVoiceRevision, planShortScriptLineVoiceAlternative, scriptLineVoiceTimingImpact, type ScriptLineVoiceRevisionInput, type ScriptLineVoiceMode } from '../../domain/scene/scriptLineVoiceRevision';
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
  assertUnchangedVoiceParticleDependencies(snapshot.project, originalShot, candidate.shots.find(row => row.id === input.shotId)!);
  // The Main analyzer works on a private verified copy. Its completion alone
  // cannot prove either original source path still has the accepted bytes.
  await verifyCurrentAudioPins(snapshot, pins, api, live);
  if (!live()) throw new Error('工程已变化，未采纳新录音。');
  return { project: candidate, receipt: { shotId: plan.shotId, dialogueId: plan.dialogueId, target: plan.target, mode, assetId: plan.assetId,
    recordingTiming: choice.recordingTiming, dialogueTiming: choice.dialogueTiming,
    subtitleTiming: { startMs: subtitleStartMs, endMs: choice.subtitleTiming.endMs },
    borrowTail: choice.borrowTail, extension: choice.extension, timingImpact: scriptLineVoiceTimingImpact(snapshot.project, candidate, input.shotId, input.dialogueId), soundChanges: choice.soundChanges, unassociatedSounds: plan.unassociatedSounds, mouth: plan.mouth, mouthPoseCount } };
}

const modeLabels: Record<ScriptLineVoiceMode, string> = {
  keep: '保留版', adjust: '调整版', 'borrow-tail': '借尾版', 'borrow-pause': '借停顿版', extend: '延镜版', tighten: '收紧版',
};
type PreparedVoice = Awaited<ReturnType<typeof prepareScriptLineVoiceCandidate>>;
type AuditionWindow = OccurrenceSoundAuditionPlan['window'];

/** Use the formal candidate's actual affected members, not a guessed number of
 * milliseconds around the audio onset. The same neighboring line identities
 * are compared in all versions, with their real (possibly moved) ends. */
function voiceComparisonWindows(snapshot: Project, shotId: string, dialogueId: string,
  variants: { id: string; project: Project; prepared?: PreparedVoice }[]) {
  const originalShot = snapshot.shots.find(row => row.id === shotId)!;
  const dialogueIds = new Set([dialogueId]);
  const audioIds = new Set<string>();
  const eventIds = new Set<string>();
  let extendsShot = false, coversShortfall = false;
  for (const { prepared } of variants) {
    if (!prepared) continue;
    const { borrowTail, soundChanges, extension } = prepared.receipt;
    borrowTail?.movedDialogueIds.forEach(id => dialogueIds.add(id));
    borrowTail?.movedAudioClipIds.forEach(id => audioIds.add(id));
    borrowTail?.followedEventIds.forEach(id => eventIds.add(id));
    soundChanges.forEach(row => audioIds.add(row.clipId));
    extendsShot ||= !!extension;
    coversShortfall ||= extension?.purpose === 'cover-shortfall';
  }
  const ordered = [...originalShot.dialogues].filter(row => row.endMs > row.startMs).sort((a, b) => a.startMs - b.startMs);
  const selectedPositions = ordered.flatMap((row, index) => dialogueIds.has(row.id) ? [index] : []);
  if (selectedPositions.length) {
    const prior = ordered[Math.min(...selectedPositions) - 1];
    const following = ordered[Math.max(...selectedPositions) + 1];
    if (prior) dialogueIds.add(prior.id);
    if (following) dialogueIds.add(following.id);
  }
  const contexts = variants.map(variant => {
    const shot = variant.project.shots.find(row => row.id === shotId)!;
    const lines = resolveCompositionDialogues(variant.project, shot);
    const clips = resolveCompositionAudioClips(variant.project, shot);
    const selectedLines = lines.filter(row => dialogueIds.has(row.id));
    const bound = new Set(selectedLines.map(row => row.audioClipId));
    const ranges = [
      ...selectedLines.flatMap(row => [row, ...(row.subtitleWindow ? [row.subtitleWindow] : [])]),
      ...clips.filter(row => bound.has(row.id) || audioIds.has(row.id)),
      ...shot.timelineEvents.filter(row => eventIds.has(row.id)),
    ];
    if (!ranges.length) throw new Error('没有可核对的对白时段。');
    const startMs = Math.max(0, Math.min(...ranges.map(row => row.startMs)));
    const compareShotEnd = coversShortfall || !!variant.prepared?.receipt.extension || (extendsShot && variant.id === 'original');
    const endMs = Math.min(shot.durationMs, compareShotEnd ? shot.durationMs : Math.max(...ranges.map(row => row.endMs)));
    return { variant, shot, clips, startMs, endMs };
  });
  // Keep complete SFX tails that actually overlap the comparison's dialogue
  // context; do not expand the window to a continuous music bed.
  for (const row of contexts) {
    // A tail that is heard only in a longer version must not extend the
    // shorter original's comparison into unrelated later sounds.
    const sounds = row.clips.filter(clip => clip.role === 'sfx' &&
      clip.startMs < row.endMs && clip.endMs > row.startMs);
    if (sounds.length) {
      row.startMs = Math.max(0, Math.min(row.startMs, ...sounds.map(clip => clip.startMs)));
      row.endMs = Math.min(row.shot.durationMs, Math.max(row.endMs, ...sounds.map(clip => clip.endMs)));
    }
  }
  const startMs = Math.min(...contexts.map(row => row.startMs));
  return contexts.map(({ variant, clips, ...row }) => {
    const window: AuditionWindow = { startMs, endMs: row.endMs };
    if (window.endMs <= startMs) throw new Error('候选没有可试听的实际时段。');
    const pins = [...new Set(clips.filter(clip => clip.startMs < window.endMs && clip.endMs > startMs && !clip.muted && clip.volume > 0)
      .map(clip => clip.assetId))].map(assetId => ({ assetId, sha256: variant.project.assets.find(asset => asset.id === assetId)?.sha256 }));
    return { id: variant.id, window, pins };
  });
}

/** A single read-only, exact-project comparison uses the existing player and
 * formal candidate preparation for every actual legal choice. A shorter take
 * is never inferred or fabricated. Adoption remains its separate native call. */
export async function prepareScriptLineVoiceComparison(snapshot: EditorProjectSnapshot, input: ScriptLineVoiceRevisionInput,
  shortAssetId: string | undefined, initialId: string, subtitleOpening: ScriptLineSubtitleOpening, api: NativeAudio,
  live: () => boolean, requestId: string) {
  if (!live()) throw new Error('工程已变化，请重新预览。');
  const plan = planScriptLineVoiceRevision(snapshot.project, input);
  if (plan.target.occurrences.some(row => !row.matchesEditing)) throw new Error('实际作品出场不一致，请先切换演法。');
  const instance = editorProjectStore.getProjectInstanceId();
  const plans = [{ prefix: 'primary', input, plan }];
  const unavailable: { id: string; label: string; reason: string }[] = [];
  if (shortAssetId) {
    try { plans.push({ prefix: 'short', ...planShortScriptLineVoiceAlternative(snapshot.project, input, plan, shortAssetId) }); }
    catch (error) {
      if (!live() || initialId.startsWith('short:')) throw error;
      unavailable.push({ id: 'short', label: '短录', reason: error instanceof Error ? error.message : '短录已不可用。' });
    }
  }
  const candidates = plans.flatMap(row => row.plan.choices.filter(choice => choice.project).map(choice =>
    ({ id: row.prefix + ':' + choice.mode, input: row.input, mode: choice.mode, label: (row.prefix === 'short' ? '短录 · ' : '') + modeLabels[choice.mode] })));
  if (initialId !== 'original' && !candidates.some(row => row.id === initialId)) {
    const initial = plans.find(row => initialId.startsWith(row.prefix + ':'));
    const choice = initial?.plan.choices.find(row => initialId === initial.prefix + ':' + row.mode);
    throw new Error(choice?.blockers.join('；') || '未选择可用换录方案。');
  }
  const variants: { id: string; label: string; project: Project; prepared?: PreparedVoice }[] = [
    { id: 'original', label: plan.oldAssetId ? '原版' : '原版（未录音）', project: snapshot.project },
  ];
  for (const candidate of candidates) {
    try {
      const prepared = await prepareScriptLineVoiceCandidate(snapshot, candidate.input, candidate.mode, subtitleOpening, api, live, requestId);
      variants.push({ id: candidate.id, label: candidate.label, project: preserveShotTakes(snapshot.project, prepared.project), prepared });
    } catch (error) {
      // A broken alternate is not a reason to take away an otherwise legal
      // selected take (or the original). It is not a playable variant.
      if (!live() || candidate.id === initialId) throw error;
      unavailable.push({ id: candidate.id, label: candidate.label,
        reason: error instanceof Error ? error.message : '候选录音无法核验。' });
    }
  }
  // The source verification belongs to each actual variant's window. One
  // unavailable alternate must not block the selected original or primary.
  let windows = voiceComparisonWindows(snapshot.project, input.shotId, input.dialogueId, variants);
  const unavailableIds = new Set<string>();
  for (const row of windows) {
    try { await verifyCurrentAudioPins(snapshot, row.pins, api, live); }
    catch (error) {
      if (!live() || row.id === initialId) throw error;
      unavailableIds.add(row.id);
      unavailable.push({ id: row.id, label: variants.find(variant => variant.id === row.id)!.label,
        reason: error instanceof Error ? error.message : '候选同期声无法核验。' });
    }
  }
  if (unavailableIds.size) {
    for (let index = variants.length - 1; index >= 0; index--) {
      if (unavailableIds.has(variants[index]!.id)) variants.splice(index, 1);
    }
    windows = voiceComparisonWindows(snapshot.project, input.shotId, input.dialogueId, variants);
  }
  const stillCurrent = () => instance !== null && editorProjectStore.getProjectInstanceId() === instance && editorProjectStore.getSnapshot() === snapshot;
  const validateSoundAudition = async (variantId: string) => {
    const row = windows.find(candidate => candidate.id === variantId);
    if (!row) throw new Error('试听版本已变化。');
    await verifyCurrentAudioPins(snapshot, row.pins, api, stillCurrent);
  };
  if (!live() || !stillCurrent()) throw new Error('工程已变化，请重新预览。');
  const initial = variants.find(row => row.id === initialId)!;
  const window = windows.find(row => row.id === initialId)!.window;
  const shortRecording = !shortAssetId ? 'missing' : variants.some(row => row.id.startsWith('short:')) ? 'provided' : 'unavailable';
  const soundAudition: OccurrenceSoundAuditionPlan = { kind: 'voice-revision', initialTakeId: initial.id, window,
    reason: (variants.some(row => row.id === 'original') ? '原版与实际合法换录' : '原版当前不可试听；实际合法换录') + (shortRecording === 'missing' ? '；未提供另一份短录' :
      shortRecording === 'unavailable' ? '；短录当前不可试听' : '（含短录）') +
      (unavailable.length ? '；不可试听：' + unavailable.map(row => row.label + '（' + row.reason + '）').join('、') : ''),
    variants: variants.map(({ id, label, project }) => {
      const window = windows.find(row => row.id === id)!.window;
      return { id, label: label + ' · 听至 ' + (window.endMs / 1000).toFixed(3) + 's', project, window };
    }) };
  const geometry: EditorialPreviewGeometry = { width: initial.project.width, height: initial.project.height, fit: 'contain',
    startTimeMs: window.startMs, startPaused: true, readOnlySource: snapshot.project, soundAudition, validateSoundAudition };
  return { project: initial.project, geometry, receipt: initial.prepared?.receipt,
    audition: { initialId, variants: soundAudition.variants.map(({ id, label, window, project }) => {
      const prepared = variants.find(row => row.id === id)?.prepared?.receipt;
      return { id, label, window, shotDurationMs: project.shots.find(shot => shot.id === input.shotId)!.durationMs,
        ...(prepared ? { mode: prepared.mode, assetId: prepared.assetId, dialogueTiming: prepared.dialogueTiming, recordingTiming: prepared.recordingTiming, timingImpact: prepared.timingImpact }
          : { assetId: plan.oldAssetId, dialogueTiming: plan.oldTiming, recordingTiming: plan.oldRecording }) };
    }),
      shortRecording, unavailable } };
}

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.script-line.voice.preview' | 'dialogue.script-line.voice.apply' }>;
export async function executeDesktopScriptLineVoiceRevision(request: DesktopAutomationRendererRequest, command: Command,
  api: NativeAudio, allowed: () => boolean, preview: (project: Project, shotId: string, range: 'shot', geometry: EditorialPreviewGeometry) => boolean): Promise<DesktopAutomationResult> {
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
    if (command.name === 'dialogue.script-line.voice.preview') {
      const initial = command.initialRecording === 'original' ? 'original' : (command.initialRecording ?? 'primary') + ':' + command.mode;
      const comparison = await prepareScriptLineVoiceComparison(snapshot, command, command.shortAssetId, initial,
        command.subtitleOpening, api, live, requestId);
      if (!live()) return { ok: false, code: 'REVISION_CONFLICT', message: '分析后工程已改变，未写入。' };
      if (!preview(comparison.project, command.shotId, 'shot', comparison.geometry)) return { ok: false, code: 'UNAVAILABLE', message: '关闭占用中的预览再试。' };
      return { ok: true, data: { ...comparison.receipt, audition: comparison.audition, changed: false, revision: snapshot.revision } };
    }
    const prepared = await prepareScriptLineVoiceCandidate(snapshot, command, command.mode, command.subtitleOpening, api, live, requestId);
    if (!live()) return { ok: false, code: 'REVISION_CONFLICT', message: '分析后工程已改变，未写入。' };
    editorProjectStore.updateProject(prepared.project, '采纳单句改稿及录音');
    const after = editorProjectStore.getSnapshot()!;
    return { ok: true, data: { ...prepared.receipt, changed: after.revision !== snapshot.revision, revision: after.revision } };
  } catch (error) { return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '新录音未应用。' }; }
  finally { clearTimeout(timer); }
}
