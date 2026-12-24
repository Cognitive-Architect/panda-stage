import { matchesGenesisDialogueBaseline } from '../../domain/scene/genesisScriptUpdate';
import { latestRecordingReview } from '../../domain/models/genesisScriptSource';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import type { Project } from '../../domain';
import { recordingTailTrimNotice, resolveRecordingSourceRange } from '../../domain/audio-contract';
import { editorialClock } from '../../domain/selectors/editorialClock';
import { isAudioAssetReady } from '../../domain/services/AutoSubtitleAudioService';
import { inspectSrt } from '../../domain/services/EditorialPresentationService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Alignment = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.alignment.inspect' }>;
const key = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\s]/gu, '');
const overlaps = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) =>
  a.startMs < b.endMs && a.endMs > b.startMs;


export function locateDialogueRecording(project: Project, { shotId, recordingAssetId, recordingEpisodeStartMs }:
  Pick<Alignment, 'shotId' | 'recordingAssetId' | 'recordingEpisodeStartMs'>) {
  const asset = project.assets.find(row => row.id === recordingAssetId);
  if (asset?.kind !== 'audio' || !isAudioAssetReady(asset) || !asset.durationMs)
    throw new Error('请选择本工程中已就绪、时长明确的录音。');
  const span = !project.activeEditorialSequenceId && editorialClock(project).spans.find(row => row.shot.id === shotId);
  if (!span) throw new Error('录音校对仅支持原工程顺序下明确的目标镜头。');
  if (!Number.isSafeInteger(recordingEpisodeStartMs + asset.durationMs)) throw new Error('录音在整集中的结束时间溢出。');
  const startMs = Math.max(0, span.startMs - recordingEpisodeStartMs);
  const endMs = Math.min(asset.durationMs, span.endMs - recordingEpisodeStartMs);
  if (endMs <= startMs) throw new Error('录音不覆盖该镜头，请核对整集起点。');
  return { asset, durationMs: asset.durationMs, span, startMs, endMs };
}

export function inspectDialogueAlignment(project: Project, command: Pick<Alignment, 'shotId' | 'recordingAssetId' | 'recordingEpisodeStartMs' | 'scriptSourceId' | 'lines' | 'timing'>) {
  const { recordingAssetId, recordingEpisodeStartMs, lines, timing } = command;
  const { asset, durationMs, startMs, endMs, span } = locateDialogueRecording(project, command);
  if (new Set(lines.map(line => line.ordinal)).size !== lines.length) throw new Error('剧本行序号重复。');

  const srt = timing.kind === 'srt'
    ? inspectSrt(timing.text, durationMs, undefined, { allowOneMsRecordingTailTrim: true }) : undefined;
  const issues = [...srt?.issues ?? []];
  // Imported transcript timing is only a caller-supplied assertion. File
  // identity is independently checked by Main for real desktop requests.
  const imported = timing.kind === 'local-asr-result' || timing.kind === 'local-alignment-result' ? timing : undefined;
  const alignment = timing.kind === 'local-alignment-result' ? timing : undefined;
  if (alignment && (alignment.window.startMs < startMs || alignment.window.endMs > endMs ||
      alignment.window.endMs <= alignment.window.startMs))
    throw new Error('强制对齐小窗必须完全位于当前镜头实际录音范围内。');
  if (imported && (imported.sourceDurationMs !== durationMs || asset.sha256 !== imported.sourceSha256))
    throw new Error('录音版本或时长已变化，请重新核对本地转写。');
  const unavailable = timing.kind === 'local-asr';
  if (unavailable) issues.push({ block: 0, message: '当前没有已核验可分发的本地识别引擎及模型；请使用 SRT、时间表、导入本地转写或手工校对。' });
  const raw = timing.kind === 'local-alignment-result' ? timing.cues.flatMap((cue, index) => {
    // The aligner's times are relative to its input window. Never silently
    // clamp a partial/out-of-window row to a cut, or create a word boundary.
    if (cue.endMs <= cue.startMs || cue.endMs > timing.window.endMs - timing.window.startMs) {
      issues.push({ block: index + 1, message: '对齐标记超出原小窗或无有效时长，请手工核对。' });
      return [];
    }
    return [{ ...cue, startMs: timing.window.startMs + cue.startMs, endMs: timing.window.startMs + cue.endMs }];
  }) : timing.kind === 'time-table' || timing.kind === 'local-asr-result' ? timing.cues.flatMap((cue, index) => {
    const range = resolveRecordingSourceRange(cue.startMs, cue.endMs, durationMs, true);
    if (!range) {
      issues.push({ block: index + 1, message: '时间标记超出录音，请手工校正。' });
      return [];
    }
    if (range.sourceTailTrimmedMs) issues.push({ block: index + 1, message: recordingTailTrimNotice });
    return [{ ...cue, endMs: range.endMs }];
  }) : srt?.cues ?? [];
  if (raw.length > 300) throw new Error('当前检查最多处理 300 条时间标记。');
  const cues = raw.map(cue => ({ ...cue, key: key(cue.text) })).sort((a, b) => a.startMs - b.startMs)
    .map((cue, index) => ({ ...cue, chronologicalCandidateIndex: index + 1 }));
  const source = command.scriptSourceId ? project.genesisScriptSources?.find(item => item.id === command.scriptSourceId) : undefined;
  const sourceShot = source?.shots.find(item => item.shotId === span.shot.id);
  const addressed = lines.filter(line => line.dialogueId !== undefined);
  if ((command.scriptSourceId || addressed.length) && (!sourceShot || addressed.length !== lines.length ||
      new Set(addressed.map(line => line.dialogueId)).size !== addressed.length))
    throw new Error('请为每条待校对行明确选择该镜头已保存的剧本对白。');
  const keyed = lines.map(line => ({ line, key: key(line.text) }));
  return {
    recordingAssetId, source: timing.kind, method: 'supplied-text-review', recognized: false, sourceReviewRange: { startMs, endMs },
    ...(alignment && { alignmentWindow: { ...alignment.window }, alignmentEvidence: 'caller-supplied-not-verified',
      aligned: false }),
    ...(unavailable && { engineStatus: 'unavailable', fallback: 'manual' }),
    ...(imported && { transcriptProvenance: { engine: imported.engine, version: imported.version,
      sourceSha256: imported.sourceSha256, sourceDurationMs: durationMs, evidence: 'caller-supplied-not-verified',
      mediaEvidence: 'catalog-only' } }),
    issues: issues.slice(0, 40),
    rows: keyed.map(({ line, key: normalized }) => {
      // Match within the addressed shot or detect a marked cue crossing its cut.
      const candidates = normalized ? cues.filter(cue => cue.key === normalized && overlaps(cue, { startMs, endMs })) : [];
      const repeated = Boolean(normalized) && keyed.filter(row => row.key === normalized).length > 1;
      const status = (timing.kind === 'manual' || unavailable) ? 'manual' : !candidates.length ? alignment ? 'window-unresolved' : 'missing'
        : candidates.length > 1 || repeated ? 'repeated'
        : candidates[0]!.startMs < startMs || candidates[0]!.endMs > endMs ? 'crosses-cut'
        : cues.some(cue => cue.chronologicalCandidateIndex !== candidates[0]!.chronologicalCandidateIndex && overlaps(cue, candidates[0]!)) ? 'overlap'
        : 'exact-text-needs-listening';
      const original = sourceShot?.dialogues.find(item => item.dialogueId === line.dialogueId);
      const live = span.shot.dialogues.find(item => item.id === line.dialogueId);
      const authoredKeep = source?.adaptationBindings?.filter(item => item.shotId === span.shot.id && item.dialogueId === line.dialogueId)
        .some(item => source?.adaptation?.links[item.index]?.action === 'keep');
      const prior = line.dialogueId ? latestRecordingReview(source?.recordingReviews, span.shot.id, line.dialogueId,
        project.shotTakes?.find(set => set.shotId === span.shot.id)?.activeId ?? null) : undefined;
      const linked = status === 'exact-text-needs-listening' && original && live && prior?.decision !== 'accepted' && !authoredKeep &&
        line.text === original.text && candidates[0]?.text === original.text &&
        sourceShot?.dialogues.filter(item => key(item.text) === normalized).length === 1 &&
        !original.confirmationReceipt && !original.creationReceipt && matchesGenesisDialogueBaseline(span.shot, live, original) &&
        !live.audioClipId && !live.preparedAudio && !live.voiceSplice &&
        !resolveDialogueSpeakerLayer(span.shot, live)?.locked && !span.shot.sharedSceneLink &&
        !project.shotFinals?.some(item => item.shotId === span.shot.id) &&
        !project.shotSplitReceipts?.some(item => item.leftId === span.shot.id || item.rightId === span.shot.id) &&
        !!asset.sha256;
      const recordingReviewCandidate = linked && live ? {
        scriptSourceId: command.scriptSourceId!, shotId: span.shot.id, recordingAssetId,
        recordingSha256: asset.sha256, recordingEpisodeStartMs,
        evidence: 'supplied-time-needs-listening', changesProject: false,
        row: { rowId: live.id, dialogueId: live.id, heard: { text: candidates[0]!.text, sourceStartMs: candidates[0]!.startMs,
          sourceEndMs: candidates[0]!.endMs, speaker: { kind: 'unknown' as const } } },
      } : undefined;
      return { ...line, status, candidateCount: candidates.length, ...(recordingReviewCandidate && { recordingReviewCandidate }),
        candidates: candidates.slice(0, 8).map(cue => ({
          chronologicalCandidateIndex: cue.chronologicalCandidateIndex, text: cue.text, manualAudioAssetId: asset.id,
          sourceStartMs: cue.startMs, sourceEndMs: cue.endMs,
          episodeRange: { startMs: recordingEpisodeStartMs + cue.startMs, endMs: recordingEpisodeStartMs + cue.endMs },
        })) };
    }),
  };
}
