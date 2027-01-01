import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { overlapsNew } from '../../domain/scene/scriptLineVoiceRevision';
import { latestRecordingReview, RecordingReviewReceiptSchema, type RecordingReviewReceipt } from '../../domain/models/genesisScriptSource';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { applyRehearsalChanges, invertRehearsalChanges, rehearsalChanges } from '../../domain/services/RehearsalChanges';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { verifyCurrentAudioPins } from '../features/dialogue/verifyCurrentAudioPins';
import { prepareScriptLineVoiceCandidate } from './desktopAutomationScriptLineVoiceRevision';
import { DIALOGUE_SPEAKER_NARRATOR, ProjectSchema, type Project } from '../../domain';
import { effectiveMuseAdaptationMode } from '../../domain/scene/museAdaptation';
import { allowsFirstRecording, matchesGenesisDialogueBaseline } from '../../domain/scene/genesisScriptUpdate';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { locateDialogueRecording } from '../../shared/dialogue-alignment';

type Review = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.recording-review' }>;

export function reviewDialogueRecording(project: Project, command: ReviewInput) {
  const { rows, recordingEpisodeStartMs, scriptSourceId } = command;
  const { asset, span, startMs, endMs } = locateDialogueRecording(project, command);
  const source = project.genesisScriptSources?.find(item => item.id === scriptSourceId);
  const origin = source?.shots.find(item => item.shotId === span.shot.id);
  if (!source || !origin) throw new Error('已保存的剧本来源不归属该镜头。');
  if (new Set(rows.map(item => item.rowId)).size !== rows.length ||
      new Set(rows.flatMap(item => item.dialogueId ? [item.dialogueId] : [])).size !== rows.filter(item => item.dialogueId).length)
    throw new Error('复核条目或剧本对白身份重复。');

  const adaptationMode = effectiveMuseAdaptationMode(source, span.shot.id) ?? 'unknown';
  return { scriptSourceId, shotId: span.shot.id, recordingAssetId: asset.id, shotStartMs: span.startMs, adaptationMode,
    evidence: 'human-supplied-transcript', scriptBasis: 'saved-authored-baseline', recognized: false, changesProject: false,
    rows: rows.map(({ rowId, dialogueId, heard }) => {
      const script = origin.dialogues.find(item => item.dialogueId === dialogueId);
      const live = span.shot.dialogues.find(item => item.id === dialogueId);
      const authoredLinks = source.adaptationBindings?.filter(item => item.shotId === span.shot.id && item.dialogueId === dialogueId)
        .flatMap(item => source.adaptation?.links[item.index] ?? []) ?? [];
      const range = heard && heard.sourceStartMs >= startMs && heard.sourceEndMs <= endMs && heard.sourceEndMs > heard.sourceStartMs
        ? { startMs: recordingEpisodeStartMs + heard.sourceStartMs, endMs: recordingEpisodeStartMs + heard.sourceEndMs } : undefined;
      const textDifference = !script ? 'no-script-line' : !heard ? 'no-recorded-line'
        : script.text === heard.text ? 'exact' : 'changed';
      const speaker = !script || !heard || heard.speaker.kind === 'unknown' ? 'unknown' :
        (script.speakerType === DIALOGUE_SPEAKER_NARRATOR ? heard.speaker.kind === 'narrator'
          : heard.speaker.kind === 'character' && heard.speaker.characterId === script.characterId) ? 'same' : 'different';
      const layer = live && resolveDialogueSpeakerLayer(span.shot, live);
      const keepTiming = !!script && !!live && (!matchesGenesisDialogueBaseline(span.shot, live, script) ||
        Boolean(project.shotFinals?.some(item => item.shotId === span.shot.id)) || Boolean(layer?.locked) ||
        authoredLinks.some(item => item.action === 'keep'));
      const keep = keepTiming || Boolean(script?.confirmationReceipt || script?.creationReceipt);
      const status = dialogueId ? !script || !live ? 'unknown-target' : !heard ? 'missing' : !range ? 'outside-shot'
        : speaker === 'different' ? 'different-speaker' : speaker === 'unknown' ? 'speaker-unverified'
        : heard.judgment?.meaning === 'changed' ? 'meaning-changed'
        : textDifference === 'exact' ? 'same-text' : keep || adaptationMode === 'faithful' ? 'keep-script'
        : heard.judgment?.meaning !== 'unchanged' || adaptationMode === 'unknown' ? 'meaning-unverified'
        : 'may-review-for-adoption' : heard ? range ? 'extra' : 'outside-shot' : 'no-input';
      const auditionKey = range && asset.sha256 ? bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson({
        scriptSourceId, shotId: span.shot.id, assetId: asset.id, sha256: asset.sha256, recordingEpisodeStartMs,
        row: { rowId, dialogueId, heard },
      })))) : undefined;
      const previous = dialogueId ? recordingDecision(project, scriptSourceId, span.shot.id, dialogueId) : undefined;
      // Exact text can bind a previously unconfirmed recording without
      // granting creative rewriting permission. Never replace an existing
      // recording, a manually altered baseline, or a live accepted decision.
      // A withdrawn or declined attempt leaves evidence but owns no live edit.
      const mayConfirmTiming = status === 'same-text' && !keepTiming && !!script && allowsFirstRecording(source, origin, script) &&
        previous?.decision !== 'accepted' && !!live &&
        !live.audioClipId && !live.preparedAudio && !live.voiceSplice &&
        !span.shot.sharedSceneLink && !project.shotSplitReceipts?.some(item => item.leftId === span.shot.id || item.rightId === span.shot.id) &&
        !!asset.sha256 && heard?.judgment?.meaning === 'unchanged';
      return { rowId, dialogueId, status, textDifference, speaker, auditionKey, mayConfirmTiming, decision: previous && { decision: previous.decision, recordingAssetId: previous.recordingAssetId, recordingHash: previous.recordingHash, recordingEpisodeStartMs: previous.recordingEpisodeStartMs, row: previous.row, originalText: previous.originalText, originalSpeaker: previous.originalSpeaker, reviewStatus: previous.reviewStatus }, protected: keep || adaptationMode === 'faithful',
        script: script && { text: script.text, characterId: script.characterId, speakerType: script.speakerType,
          sourceKeys: [...new Set(authoredLinks.flatMap(item => item.sourceKeys))],
          sourceVersion: script.sourceRevision?.version ?? source.adaptation?.version },
        heard, recordingRange: range, currentText: script ? live?.text : undefined };
    }),
  };
}

type Decision = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.recording-review.decide' }>;
type ReviewInput = Pick<Review, 'scriptSourceId' | 'shotId' | 'recordingAssetId' | 'recordingEpisodeStartMs' | 'rows'>;

type DecisionInput = Pick<Decision, 'scriptSourceId' | 'shotId' | 'recordingAssetId' | 'recordingEpisodeStartMs' | 'row' | 'decision' | 'auditionKey'>;
type NativeAudio = Pick<PandaStageBridge['assets'], 'readAudio' | 'analyzeMouthPoses' | 'cancelMouthPoseAnalysis' | 'analyzeDialogueSilence'>;
export function recordingDecision(project: Project, sourceId: string, shotId: string, dialogueId: string) {
  const takeId = project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null;
  return latestRecordingReview(project.genesisScriptSources?.find(row => row.id === sourceId)?.recordingReviews,
    shotId, dialogueId, takeId);
}
function saveDecision(project: Project, sourceId: string, receipt: RecordingReviewReceipt) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source) throw new Error('剧本来源已失效。');
  const reviews = source.recordingReviews ?? [];
  const previous = latestRecordingReview(reviews, receipt.shotId, receipt.dialogueId, receipt.takeId);
  // Keep old terminal evidence when the human explicitly starts a new attempt.
  // Withdrawing the current accepted edit closes just that receipt; older
  // attempts remain untouched. Repeating an identical refusal is a net zero.
  if (receipt.decision === 'declined' && previous && stableReceiptJson(previous) === stableReceiptJson(receipt)) return project;
  if (receipt.decision === 'withdrawn' && previous?.decision !== 'accepted') throw new Error('本句当前采纳记录已失效。');
  const recordingReviews = receipt.decision === 'withdrawn'
    ? reviews.map(row => row === previous ? receipt : row)
    : [...reviews, receipt];
  return ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources?.map(row => row.id !== sourceId ? row : {
    ...row, recordingReviews,
  }) });
}
function acceptedScope(project: Project, shot: Project['shots'][number], dialogueId: string) {
  const line = shot.dialogues.find(row => row.id === dialogueId)!;
  return stableReceiptJson({ durationMs: shot.durationMs, fps: project.fps,
    line, clip: shot.audioClips.find(row => row.id === line.audioClipId),
    poses: shot.timelineEvents.filter(row => row.type === 'mouth-pose' && row.dialogueId === dialogueId),
    anchors: shot.dialogueAnchors?.filter(row => row.dialogueId === dialogueId),
    cues: shot.effectCues?.filter(row => row.dialogueIds?.includes(dialogueId) || row.driver.kind === 'dialogue' && row.driver.id === dialogueId ||
      line.audioClipId && (row.audioClipIds.includes(line.audioClipId) || row.lockedAudioClipIds?.includes(line.audioClipId) || row.driver.kind === 'audio' && row.driver.id === line.audioClipId)),
  });
}
/** Same native audio validation and candidate preparation for GUI and Agent. */
export async function prepareRecordingDecision(snapshot: EditorProjectSnapshot, input: DecisionInput, api: NativeAudio,
  live: () => boolean, requestId: string) {
  const { project } = snapshot;
  if (!live()) throw new Error('工程已变化，请重新核对。');
  assertShotEditable(project, input.shotId);
  const review = reviewDialogueRecording(project, { ...input, rows: [input.row] });
  const row = review.rows[0]!, dialogueId = row.dialogueId;
  if (!dialogueId || !row.script || row.currentText === undefined) throw new Error('请明确选择对应的原稿对白。');
  const shot = project.shots.find(row => row.id === input.shotId)!;
  const line = shot.dialogues.find(row => row.id === dialogueId)!;
  const layer = resolveDialogueSpeakerLayer(shot, line);
  if (layer?.locked || shot.sharedSceneLink || project.shotSplitReceipts?.some(row => row.leftId === shot.id || row.rightId === shot.id))
    throw new Error('当前对白属于锁定、共享或拆分镜头，保留现状。');
  const current = recordingDecision(project, input.scriptSourceId, shot.id, dialogueId);

  const takeId = project.shotTakes?.find(row => row.shotId === shot.id)?.activeId ?? null;
  const asset = project.assets.find(row => row.id === input.recordingAssetId);
  if (asset?.kind !== 'audio' || !asset.sha256) throw new Error('请先选择具有内容校验的原录音。');
  const pins = [{ assetId: asset.id, sha256: asset.sha256 }];
  if (input.decision === 'withdraw') {
    if (!current || current.decision !== 'accepted' || current.recordingAssetId !== asset.id ||
        current.recordingHash !== asset.sha256 || current.recordingEpisodeStartMs !== input.recordingEpisodeStartMs ||
        stableReceiptJson(current.row) !== stableReceiptJson(input.row))
      throw new Error('找不到本句当前演法的已采纳记录。');
    if (current.acceptedScope !== acceptedScope(project, shot, dialogueId)) throw new Error('本句当前状态与采纳时不同，保留之后的手修。');
    if (current.originalAudio) pins.push(current.originalAudio);
    await verifyCurrentAudioPins(snapshot, pins, api, live);
    const restored = applyRehearsalChanges(project, invertRehearsalChanges(current.changes), { requireSemanticBaseline: true });
    if (restored.conflicts.length)
      throw new Error('本句或其关联内容已另行修改，请保留当前编辑。');
    const restoredLine = restored.project.shots.find(row => row.id === shot.id)?.dialogues.find(row => row.id === dialogueId);
    const restoredShot = restored.project.shots.find(row => row.id === shot.id)!;
    const originalClip = restoredShot.audioClips.find(row => row.id === restoredLine?.audioClipId);
    const currentClip = shot.audioClips.find(row => row.id === line.audioClipId);
    if (restoredLine && (restoredShot.dialogues.some(row => row.id !== dialogueId && overlapsNew(line, restoredLine, row)) ||
        originalClip && restoredShot.audioClips.some(row => row.id !== originalClip.id && row.role === 'dialogue' &&
          overlapsNew(currentClip ?? { startMs: line.startMs, endMs: line.startMs }, originalClip, row))))
      throw new Error('恢复原句会覆盖之后设置的对白时段，保留现状。');
    if (!restoredLine) throw new Error('无法恢复原句。');
    if (!live()) throw new Error('工程已变化，请重新核对。');
    return { project: saveDecision(restored.project, input.scriptSourceId, { ...current, decision: 'withdrawn' }),
      review, receipt: current };
  }
  if (current?.decision === 'accepted') throw new Error('本句已采纳，先明确撤回该记录。');
  await verifyCurrentAudioPins(snapshot, pins, api, live);
  const evidence = { shotId: shot.id, dialogueId, takeId, recordingAssetId: asset.id, recordingHash: asset.sha256,
    recordingEpisodeStartMs: input.recordingEpisodeStartMs, row: input.row, originalText: row.script.text,
    originalSpeaker: { characterId: row.script.characterId, speakerType: row.script.speakerType }, reviewStatus: row.status };
  if (input.decision === 'decline') {
    const receipt = RecordingReviewReceiptSchema.parse({ ...evidence, decision: 'declined', changes: [] });
    return { project: saveDecision(project, input.scriptSourceId, receipt), review, receipt };
  }
  if ((row.status !== 'may-review-for-adoption' && !row.mayConfirmTiming) || !row.heard || !row.recordingRange) throw new Error('本句不具备语义不变且同一说话人的改编证据，保留原文。');
  if (input.decision === 'accept' && (!row.auditionKey || input.auditionKey !== row.auditionKey))
    throw new Error('请先试听核对本条录音，并明确确认当前原音范围。');
  const prepared = await prepareScriptLineVoiceCandidate(snapshot, { sourceId: input.scriptSourceId, shotId: shot.id, dialogueId,
    text: row.heard.text, assetId: asset.id, sourceStartMs: row.heard.sourceStartMs, sourceEndMs: row.heard.sourceEndMs,
    recordingStartMs: row.recordingRange.startMs - review.shotStartMs }, 'adjust', 'keep', api, live, requestId);
  const changes = rehearsalChanges(project, { ...project, shots: prepared.project.shots }, [shot.id]);
  const original = shot.audioClips.find(row => row.id === line.audioClipId);
  const originalAsset = original && project.assets.find(row => row.id === original.assetId);
  if (original && !originalAsset?.sha256) throw new Error('原录音没有可追溯的内容校验。');
  const receipt = RecordingReviewReceiptSchema.parse({ ...evidence, decision: 'accepted', changes, auditionKey: input.auditionKey, acceptedScope: acceptedScope(prepared.project, prepared.project.shots.find(row => row.id === shot.id)!, dialogueId),
    originalAudio: originalAsset?.sha256 ? { assetId: originalAsset.id, sha256: originalAsset.sha256 } : undefined });
  return { project: input.decision === 'preview' ? preserveShotTakes(project, prepared.project)
    : saveDecision(prepared.project, input.scriptSourceId, receipt), review, receipt };
}
export async function executeRecordingDecision(request: DesktopAutomationRendererRequest, command: Decision, api: NativeAudio,
  allowed: () => boolean, preview: (project: Project, shotId: string, range: 'shot', geometry: { width: number; height: number; fit: 'contain'; startTimeMs: number }) => boolean) {
  const snapshot = editorProjectStore.getSnapshot(), instance = editorProjectStore.getProjectInstanceId();
  if (!snapshot || command.session.sessionId !== request.sessionId || command.session.instanceId !== instance ||
      command.session.projectId !== snapshot.project.id) return { ok: false as const, code: 'STALE_SESSION' as const, message: '工程会话已改变。' };
  if (snapshot.revision !== command.expectedRevision) return { ok: false as const, code: 'REVISION_CONFLICT' as const, message: '重新核对录音。' };
  const live = () => allowed() && Date.now() < request.deadlineMs && editorProjectStore.getSnapshot() === snapshot && editorProjectStore.getProjectInstanceId() === instance;
  const requestId = crypto.randomUUID();
  const timer = setTimeout(() => void api.cancelMouthPoseAnalysis(requestId).catch(() => undefined), Math.max(0, request.deadlineMs - Date.now()));
  try {
    editorProjectStore.assertProjectOperationIdle();
    const result = await prepareRecordingDecision(snapshot, command, api, live, requestId);
    if (!live()) throw new Error('工程已变化，请重新核对。');
    if (command.decision === 'preview') {
      const range = result.review.rows[0]!.recordingRange!;
      if (!preview(result.project, command.shotId, 'shot', { width: result.project.width, height: result.project.height,
        fit: 'contain', startTimeMs: Math.max(0, range.startMs - result.review.shotStartMs - 250) }))
        throw new Error('请先关闭当前预览。');
    } else editorProjectStore.updateProject(result.project, '逐句录音校对');
    return { ok: true as const, data: { decision: command.decision, changed: editorProjectStore.getSnapshot() !== snapshot,
      revision: editorProjectStore.getSnapshot()!.revision, row: result.review.rows[0] } };
  } catch (error) { return { ok: false as const, code: 'COMMAND_FAILED' as const, message: error instanceof Error ? error.message : '录音校对未应用。' }; }
  finally { clearTimeout(timer); }
}
