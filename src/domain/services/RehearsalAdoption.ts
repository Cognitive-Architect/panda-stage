import { editorialSourceTime } from '../selectors/editorialTiming';
import { mapProjectTime } from '../selectors/projectTime';
import type { Project } from '../models/project';
import { resolveDialogueVoiceParts } from '../selectors/dialogue-voice';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import type { RehearsalDeferredBeat, RehearsalRequiredCue } from '../../shared/desktop-automation-rehearsal-api';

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
    if (line?.voiceSplice) {
      const splice = line.voiceSplice;
      const startMs = line.startMs, endMs = line.endMs;
      const parts = resolveDialogueVoiceParts(shot, line, id => project.assets.find(row => row.id === id));
      if (endMs <= startMs || endMs > shot.durationMs || parts.length !== splice.clips.length ||
          parts.some(({ clip, asset, endMs: audibleEnd }, index) => {
            const registered = splice.clips[index]!;
            const replacement = registered.id === splice.replacementClipId;
            return clip.id !== registered.id || clip.assetId !== registered.assetId || clip.startMs !== registered.startMs ||
              clip.endMs !== registered.endMs || clip.offsetMs !== registered.offsetMs || clip.muted || clip.volume <= 0 ||
              asset.metadata?.status === 'error' || !asset.durationMs || audibleEnd !== clip.endMs ||
              asset.sha256 !== (replacement ? splice.replacementHash : splice.sourceHash);
          })) return { required: item, error: '必要对白的剪接录音缺失、静音或已变更。' } as const;
      let cursor = startMs;
      for (const part of parts) {
        if (part.endMs <= cursor || cursor >= endMs) continue;
        if (part.startMs > cursor) break;
        cursor = part.endMs;
      }
      if (cursor < endMs) return { required: item, error: '必要对白的剪接录音未连续覆盖所选表演时段。' } as const;
      return { required: item, startMs, endMs, audioParts: parts.map(({ clip, asset }) => ({
        id: asset.id, sha256: asset.sha256!, clipId: clip.id, startMs: clip.startMs, endMs: clip.endMs, sourceStartMs: clip.offsetMs,
      })) };
    }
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


/** Confirm the authored note addresses the current rehearsal scope. It supplies no media proof. */
export function invalidRehearsalDeferredBeat(project: Project, shotIds: readonly string[], beats: readonly RehearsalDeferredBeat[]) {
  return beats.find(({ shotId, startMs, endMs, location }) => {
    const shot = shotIds.includes(shotId) && project.shots.find(row => row.id === shotId);
    if (!shot || endMs > shot.durationMs) return true;
    if (!location) return false;
    if (!editorialSequence(project, location.sequenceId)) return true;
    const view = editorialView(project, location.sequenceId);
    const span = editorialClock(view).spans.find(row => row.occurrence?.id === location.occurrenceId);
    return !span || span.occurrence?.exchange?.gap || span.shot.id !== shotId ||
      startMs < span.sourceInMs || endMs > span.sourceOutMs;
  });
}

/** Navigate today's exact source / occurrence, not the historical picture or take. */
export function locateRehearsalDeferredBeat(project: Project, beat: RehearsalDeferredBeat) {
  if (invalidRehearsalDeferredBeat(project, [beat.shotId], [beat])) return;
  const { location, startMs, endMs, shotId } = beat;
  if (!location) return { kind: 'source' as const, timeMs: startMs };
  if (project.activeEditorialSequenceId !== location.sequenceId) return;
  const { spans } = editorialClock(project);
  const span = spans.find(row => row.occurrence?.id === location.occurrenceId && row.shot.id === shotId);
  if (!span?.occurrence) return;
  const { takeId } = span.occurrence;
  if (takeId && !project.shotTakes?.find(set => set.shotId === shotId)?.takes.some(take => take.id === takeId)) return;
  // Avoid transfer/blend frames: this action locates one specific current appearance.
  let lower = span.startMs + span.transitionMs;
  const limit = Math.min(span.endMs, spans[span.index + 1]?.startMs ?? span.endMs);
  let upper = limit;
  // Native source time is monotone (including reverse and rounded rates).
  // Search for the first owned sample inside the recorded half-open interval.
  while (lower < upper) {
    const mid = lower + Math.floor((upper - lower) / 2);
    const sourceTime = editorialSourceTime(span, mid);
    if (span.reverse ? sourceTime >= endMs : sourceTime < startMs) lower = mid + 1;
    else upper = mid;
  }
  if (lower >= limit) return;
  const position = mapProjectTime(project, lower);
  if (position.occurrenceId !== location.occurrenceId || position.shot?.id !== shotId ||
      position.shotLocalTimeMs < startMs || position.shotLocalTimeMs >= endMs) return;
  return { kind: 'occurrence' as const, timeMs: position.projectTimeMs };
}
