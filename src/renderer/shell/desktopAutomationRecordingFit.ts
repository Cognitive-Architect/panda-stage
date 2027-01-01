import { ProjectSchema, isNarratorDialogue, type Project } from '../../domain';
import { occurrenceId, trimCompositionAudioOccurrence, type CompositionAudioOccurrence } from '../../domain/composition-audio-occurrences';
import { editorialAudioForSpan } from '../../domain/selectors/editorialAudio';
import { editorialClock, editorialView } from '../../domain/selectors/editorialClock';
import { resolveEditorialAudioMix, type EditorialMixClip } from '../../domain/selectors/editorialMix';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { resolveDialogueVoiceParts } from '../../domain/selectors/dialogue-voice';
import { matchDialogueAudioRows } from '../../domain/services/AutoSubtitleAudioService';
import { DialogueService, type RecordingSteps } from '../../domain/services/DialogueService';
import { preserveShotTakes } from '../../domain/services/ShotTakeService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Schedule = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.schedule.plan' | 'dialogue.schedule.apply' }>;
type Window = { startMs: number; endMs: number };
const overlaps = (a: Window, b: Window) => a.startMs < b.endMs && b.startMs < a.endMs;

type RecordedWindow = { dialogueId: string; clipId: string; assetId: string; sourceStartMs: number; before: Window; after: Window };

function mixCovers(clips: EditorialMixClip[], expected: CompositionAudioOccurrence) {
  let end = expected.startMs;
  for (const clip of clips) {
    if (clip.volume <= 0 || clip.role !== 'dialogue' || clip.bus !== 'dialogue' ||
        clip.assetId !== expected.assetId || (clip.playbackRate ?? 1) !== (expected.playbackRate ?? 1) ||
        !!clip.reverse !== !!expected.reverse || clip.startMs < expected.startMs || clip.endMs > expected.endMs) continue;
    const slice = trimCompositionAudioOccurrence(expected, clip.startMs, clip.endMs);
    if (slice.offsetMs !== clip.offsetMs || (slice.sourceEndMs ?? slice.offsetMs + slice.endMs - slice.startMs) !==
        (clip.sourceEndMs ?? clip.offsetMs + clip.endMs - clip.startMs)) continue;
    const bounds = clip.gainEnvelope;
    // A fade endpoint may be silent. A positive-length silent span is not
    // audible coverage, even if the clip's container covers that interval.
    const windows = bounds?.length ? bounds.slice(1).flatMap((point, index) => {
      const start = bounds[index]!;
      return start.gain > 0 || point.gain > 0 ? [{ startMs: start.timeMs, endMs: point.timeMs }] : [];
    }) : [clip];
    for (const window of windows) {
      if (window.startMs <= end) end = Math.max(end, window.endMs);
    }
    if (end >= expected.endMs) return true;
  }
  return false;
}

function incompleteEditorialRecordings(project: Project, shotId: string, recordings: RecordedWindow[]) {
  const blocked = new Map<string, Set<string>>();
  const block = (dialogueId: string, occurrenceId: string) => {
    const occurrences = blocked.get(dialogueId);
    if (occurrences) occurrences.add(occurrenceId);
    else blocked.set(dialogueId, new Set([occurrenceId]));
  };
  if (!recordings.length) return blocked;
  const activeTake = project.shotTakes?.find(set => set.shotId === shotId)?.activeId;
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  for (const sequence of project.editorialSequences ?? []) {
    if (!sequence.occurrences.some(occurrence => occurrence.shotId === shotId)) continue;
    const view = editorialView(project, sequence.id);
    const expected = new Map<string, Array<{ dialogueId: string; occurrenceId: string; clip: CompositionAudioOccurrence }>>();
    for (const span of editorialClock(view).spans) {
      if (!span.occurrence || span.shot.id !== shotId) continue;
      const occurrence = span.occurrence;
      const source = { startMs: span.sourceInMs, endMs: span.sourceOutMs };
      const lines = new Map(span.shot.dialogues.map(line => [line.id, line]));
      const native = new Map(span.shot.audioClips.map(clip => [clip.id, clip]));
      const relevant = recordings.flatMap(recording => {
        const line = lines.get(recording.dialogueId);
        if (!line) return [];
        const parts = resolveDialogueVoiceParts(span.shot, line, id => assets.get(id));
        const expectedCount = line.voiceSplice?.clips.length ?? (line.audioClipId ? 1 : 0);
        // Existing alternate takes can intentionally place their native audio
        // before/after the authored subtitle. Respect that actual placement
        // and its gaps, but keep legacy estimates for unbound/broken audio.
        const visible = parts.filter(part => overlaps(part.clip, source));
        const raw = native.get(recording.clipId);
        const matchesNew = line.audioClipId === recording.clipId && !line.voiceSplice && raw?.assetId === recording.assetId &&
          raw.offsetMs === recording.sourceStartMs && raw.startMs === recording.after.startMs && raw.endMs === recording.after.endMs;
        const intersects = matchesNew ? overlaps(source, recording.before) || overlaps(source, recording.after)
          : visible.length > 0 || (!expectedCount || parts.length !== expectedCount) && overlaps(source, line);
        return intersects ? [{ recording, matchesNew, visible, validParts: parts.length === expectedCount }] : [];
      });
      if (!relevant.length) continue;
      const projected = new Map(editorialAudioForSpan(view, span).map(clip => [clip.id, clip]));
      // A delay may carry a complete recording into the next picture. Verify
      // coverage in the final sequence mix, not against the picture boundary.
      const shift = span.startMs + (occurrence.dialogueOffsetMs ?? 0);
      const expectClip = (dialogueId: string, clip: CompositionAudioOccurrence) => {
        const requirement = { dialogueId, occurrenceId: occurrence.id,
          clip: { ...clip, startMs: clip.startMs + shift, endMs: clip.endMs + shift } };
        const requirements = expected.get(clip.id);
        if (requirements) requirements.push(requirement);
        else expected.set(clip.id, [requirement]);
      };
      for (const { recording, matchesNew, visible, validParts } of relevant) {
        const { dialogueId, clipId, after } = recording;
        const clip = projected.get(occurrenceId(occurrence.id, [], clipId));
        if (matchesNew && clip && source.startMs <= after.startMs && after.endMs <= source.endMs) {
          expectClip(dialogueId, clip);
          continue;
        }
        if (!matchesNew && occurrence.takeId && occurrence.takeId !== activeTake) {
          // An inactive take can already own its own audible version. Do
          // not require it to pick up the active take's replacement. Prove
          // each visible part in the same mix, including a spliced recording.
          if (validParts && visible.length) {
            const clips = visible.map(part => part.asset.metadata?.status !== 'error' && !part.clip.muted &&
              part.clip.volume > 0 && part.endMs >= Math.min(part.clip.endMs, source.endMs)
              ? projected.get(occurrenceId(occurrence.id, [], part.clip.id)) : undefined);
            if (clips.every(voice => voice !== undefined)) {
              for (const voice of clips) expectClip(dialogueId, voice);
              continue;
            }
          }
        }
        block(dialogueId, occurrence.id);
      }
    }
    if (!expected.size) continue;
    const byId = new Map<string, EditorialMixClip[]>();
    for (const clip of resolveEditorialAudioMix(view)?.clips ?? []) {
      const id = clip.mixSourceClipId ?? clip.id;
      if (!expected.has(id)) continue;
      const pieces = byId.get(id);
      if (pieces) pieces.push(clip);
      else byId.set(id, [clip]);
    }
    for (const [id, ranges] of expected) {
      for (const range of ranges) {
        if (!mixCovers(byId.get(id) ?? [], range.clip)) block(range.dialogueId, range.occurrenceId);
      }
    }
  }
  return blocked;
}

export function prepareEstimatedRecordingFit(project: Project, command: Schedule, assertAvailable: (id: string) => void,
  steps?: ReadonlyMap<string, RecordingSteps>) {
  const { shotId } = command;
  const original = project.shots.find(shot => shot.id === shotId);
  if (!original || command.startMs !== 0 ||
      command.gapMs !== undefined || command.speechPace !== undefined || command.overlap !== undefined ||
      (command.name === 'dialogue.schedule.apply' && command.extendShotToMs !== undefined)) {
    throw new Error('补录沿用原对白起点，不与重新排轴、允许重叠或延长镜头同时使用。');
  }
  const ids = new Set<string>();
  const requests = command.rows.map((row, index) => {
    const { existingDialogueId, manualAudioAssetId } = row;
    if (!existingDialogueId || !manualAudioAssetId || row.episodeRange || row.durationMs !== undefined ||
        ids.has(existingDialogueId)) {
      throw new Error('补录须逐句明确不同的已有对白 ID、录音 ID；不要同时指定新时段。');
    }
    ids.add(existingDialogueId);
    return { ...row, existingDialogueId, manualAudioAssetId, draftRowId: String(index + 1), sourceLineNumber: index + 1 };
  });
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const existing = original.dialogues.map(line => ({ line,
    voice: resolveDialogueVoiceParts(original, line, id => assets.get(id)),
  }));
  const occurrences = project.editorialSequences?.flatMap(sequence => sequence.occurrences.filter(
    occurrence => occurrence.shotId === shotId,
  )) ?? [];
  const activeTake = project.shotTakes?.find(set => set.shotId === shotId)?.activeId;
  const editedOccurrences = occurrences.filter(occurrence => !occurrence.takeId || occurrence.takeId === activeTake);
  const matches = matchDialogueAudioRows(project, requests, { shotId }).rows;
  const service = new DialogueService();
  const staged: Window[] = [];
  const recordings: RecordedWindow[] = [];
  let next = project;
  const prepared = matches.map((match, index) => {
    const row = requests[index]!;
    const found = existing.find(item => item.line.id === row.existingDialogueId);
    const line = found?.line;
    const base = { ordinal: row.ordinal, dialogueId: row.existingDialogueId, assetId: row.manualAudioAssetId,
      sourceStartMs: match.sourceStartMs, sourceEndMs: match.sourceEndMs,
      ...(line ? { before: { startMs: line.startMs, endMs: line.endMs } } : {}),
    };
    const blocked = (message: string) => ({ ...base, status: 'needs-review', message });
    if (!line || !found || line.text !== row.text) return blocked('对白身份或原文已变；请重新确认录音对应句。');
    const speaker = resolveDialogueSpeakerLayer(original, line);
    const speakerMatches = isNarratorDialogue(line)
      ? row.speakerType === 'narrator' && row.characterId === undefined && row.speakerLayerId === undefined
      : row.speakerType === 'character' && row.characterId === line.characterId &&
        ((line.speakerLayerId === null && row.speakerLayerId === null) ||
          (speaker !== undefined && row.speakerLayerId === speaker.id));
    if (!speakerMatches) return blocked('说话人或实例不能精确核对；请选择原说话人实例，或明确沿用已有画外声。');
    if (!match.ready || match.durationMs === null || match.sourceStartMs === null || match.sourceEndMs === null) {
      return blocked(match.issueMessage ?? '录音尚未就绪。');
    }
    const after = { startMs: line.startMs, endMs: line.startMs + match.durationMs };
    const mouthPoseIds = original.timelineEvents.flatMap(event =>
      event.type === 'mouth-pose' && event.dialogueId === line.id ? [event.id] : []);
    const anchors = original.dialogueAnchors?.filter(anchor => anchor.dialogueId === line.id) ?? [];
    const cues = original.effectCues?.filter(cue => cue.dialogueIds?.includes(line.id) ||
      (cue.driver.kind === 'dialogue' && cue.driver.id === line.id) ||
      (cue.driver.kind === 'dialogue-anchor' && anchors.some(anchor => anchor.id === cue.driver.id))) ?? [];
    const evidence = { ...base, after, speakerLayerId: speaker?.id, mouthPoseIds,
      anchorIds: anchors.map(anchor => anchor.id), reactionCueIds: cues.map(cue => cue.id),
      editorialOccurrenceIds: occurrences.map(occurrence => occurrence.id),
    };
    const review = (message: string) => ({ ...evidence, status: 'needs-review', message });
    if (line.audioClipId) {
      const proven = found.voice.length === 1 ? found.voice[0] : undefined;
      if (line.voiceSplice || !proven || proven.clip.assetId !== row.manualAudioAssetId ||
          proven.clip.offsetMs !== match.sourceStartMs || proven.startMs !== after.startMs || proven.endMs !== after.endMs ||
          proven.clip.endMs !== after.endMs || line.endMs !== after.endMs) {
        return review('已有正式录音或局部换录，保留当前版本。');
      }
      recordings.push({ dialogueId: line.id, clipId: proven.clip.id, assetId: row.manualAudioAssetId,
        sourceStartMs: match.sourceStartMs, before: line, after });
      return { ...evidence, status: 'already-bound', audioClipId: proven.clip.id };
    }
    if (project.shotFinals?.some(final => final.shotId === shotId) || speaker?.locked ||
        line.preparedAudio || line.audioDurationMode !== 'auto' || line.endMs <= line.startMs ||
        line.subtitleWindow || mouthPoseIds.length > 0 ||
        (after.endMs !== line.endMs && (anchors.some(anchor => anchor.edge === 'end') || cues.length > 0))) {
      return review('本句或相关镜头已有锁定、手修、待用录音或受影响的动作/声音锚点；保留原版。');
    }
    if (line.speechSteps && !steps?.has(row.manualAudioAssetId))
      return review('未能核对这句录音的完整口型，请检查录音版本、许可和时长。');
    const crossesCut = editedOccurrences.some(occurrence => [occurrence.sourceInMs, occurrence.sourceOutMs].some(
      cut => cut > line.startMs && Math.min(after.endMs, line.endMs) <= cut && cut < Math.max(after.endMs, line.endMs),
    ));
    if (after.endMs > original.durationMs || crossesCut ||
        existing.some(item => item.line.id !== line.id &&
          ((item.line.endMs > item.line.startMs && overlaps(after, item.line)) || item.voice.some(voice => overlaps(after, voice)))) ||
        staged.some(candidate => overlaps(after, candidate))) {
      return review('录音不能只靠现有停顿放入，或改变剪辑切口处的声音；保留原版。');
    }
    try {
      assertAvailable(row.manualAudioAssetId);
      const candidate = service.bindAudio(next, { shotId, dialogueId: line.id, assetId: row.manualAudioAssetId,
        recordingSteps: line.speechSteps ? steps?.get(row.manualAudioAssetId) : undefined,
        sourceStartMs: match.sourceStartMs, sourceEndMs: match.sourceEndMs });
      const clipId = candidate.shots.find(shot => shot.id === shotId)?.dialogues.find(dialogue => dialogue.id === line.id)?.audioClipId;
      if (!clipId) return review('找不到本次补录的正式音轨。');
      next = candidate;
      recordings.push({ dialogueId: line.id, clipId, assetId: row.manualAudioAssetId,
        sourceStartMs: match.sourceStartMs, before: line, after });
      staged.push(after);
      return { ...evidence, status: 'fits' };
    } catch (error) {
      return review(error instanceof Error ? error.message : '录音无法安全绑定。');
    }
  });
  // Preview the same inactive-take preservation that the store will
  // apply on commit. Return the unre-based edit so the store does it once.
  const incomplete = incompleteEditorialRecordings(preserveShotTakes(project, next), shotId, recordings);
  const rows = prepared.map(row => {
    const unfilled = incomplete.get(row.dialogueId);
    return unfilled ? { ...row, status: 'needs-review', unfilledEditorialOccurrenceIds: [...unfilled],
      message: '所列出镜未能完整播放本句补录；保留原版，请核对所选演法、剪辑或混音。' } : row;
  });
  const canApply = rows.every(row => row.status !== 'needs-review');
  const receipt = { recordingFit: 'existing-gaps', canApply, rows };
  if (command.name === 'dialogue.schedule.plan') return { project: null, receipt };
  if (!canApply) throw new Error('有补录需要复核；本次没有改变工程。请先查看计划。');
  return { project: next === project ? project : ProjectSchema.parse(next), receipt };
}
