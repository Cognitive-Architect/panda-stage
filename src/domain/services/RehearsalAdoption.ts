import { editorialSourceTime } from '../selectors/editorialTiming';
import { mapProjectTime } from '../selectors/projectTime';
import type { Project } from '../models/project';
import { resolveDialogueVoiceParts } from '../selectors/dialogue-voice';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { editorialAudioInterval } from '../selectors/editorialAudio';
import { editorialMixClips, gainEnvelopeAt } from '../selectors/editorialMix';
import { occurrenceId as audioOccurrenceId } from '../composition-audio-occurrences';
import type { RehearsalAdoptionTarget, RehearsalDeferredBeat, RehearsalRequiredCue } from '../../shared/desktop-automation-rehearsal-api';

const cueName = (kind: RehearsalRequiredCue['kind']) => kind === 'action' ? '必要动作' : '必要录音';
const inaudibleCue = '必要录音不在所选出镜的完整可听区间内，或已在作品混音中静音。';

function audibleEditorialCue(project: Project, span: EditorialSpan, role: 'dialogue' | 'sfx',
  clipId: string, assetId: string, startMs: number, endMs: number) {
  const occurrence = span.occurrence!;
  if (startMs < span.sourceInMs || endMs > span.sourceOutMs || endMs <= startMs) return false;
  const shift = span.startMs + (role === 'dialogue' ? occurrence.dialogueOffsetMs ?? 0 : 0);
  const { localStart, localEnd } = editorialAudioInterval(span, startMs, endMs);
  const nativeId = audioOccurrenceId(occurrence.id, [], clipId);
  // Combined mix rows cannot prove native provenance if an explicitly authored
  // mix clip has the same identity.
  if (editorialSequence(project)?.audioMix?.clips?.some(clip => clip.id === nativeId)) return false;
  let cursor = localStart + shift;
  const limit = localEnd + shift;
  if (limit <= cursor) return false;
  // A complex gain envelope may partition one native clip into several mix rows.
  for (const clip of editorialMixClips(project) ?? []) {
    if ((clip.mixSourceClipId ?? clip.id) !== nativeId || clip.assetId !== assetId || clip.role !== role ||
        clip.volume <= 0 || clip.endMs <= cursor || clip.startMs > cursor) continue;
    const end = Math.min(clip.endMs, limit);
    if (clip.gainEnvelope) {
      const points = [cursor, ...clip.gainEnvelope.filter(point => point.timeMs > cursor && point.timeMs < end)
        .map(point => point.timeMs), end];
      if (points.some((time, index) => index > 0 && gainEnvelopeAt(clip.gainEnvelope, time) === 0 &&
          gainEnvelopeAt(clip.gainEnvelope, points[index - 1]!) === 0)) return false;
    }
    cursor = end;
    if (cursor === limit) return true;
  }
  return false;
}

/** Check explicit creative requirements, not inferred script intent or a visual quality judgement. */
export function rehearsalRequiredCues(project: Project, shotIds: readonly string[], required: readonly RehearsalRequiredCue[],
  describe?: (index: number, target: RehearsalAdoptionTarget) => void) {
  const scope = new Set(shotIds);
  return required.map((item, index) => {
    const sourceShot = scope.has(item.shotId) && project.shots.find(row => row.id === item.shotId);
    if (!sourceShot) return { required: item, error: '所需内容不属于本段排练。' } as const;
    describe?.(index, { shotName: sourceShot.name.slice(0, 120) });
    let view = project;
    let span: EditorialSpan | undefined;
    let takeName: string | undefined;
    let appearance: { sequenceId: string; occurrenceId: string; takeId?: string } | undefined;
    if (item.location || project.activeEditorialSequenceId) {
      const sequence = editorialSequence(project, item.location?.sequenceId);
      if (!sequence) return { required: item, error: `指定作品序列不存在，无法核对${cueName(item.kind)}。` } as const;
      view = editorialView(project, sequence.id);
      const matches = editorialClock(view).spans.filter(row => row.shot.id === item.shotId &&
        row.occurrence && !row.occurrence.exchange?.gap && (!item.location || row.occurrence.id === item.location.occurrenceId));
      if (matches.length !== 1) return { required: item, error: `请定位同一镜头的确切出镜，再核对${cueName(item.kind)}。` } as const;
      span = matches[0]!;
      describe?.(index, { shotName: sourceShot.name.slice(0, 120), occurrence: span.index + 1 });
      const occurrence = span.occurrence!;
      const takes = project.shotTakes?.find(set => set.shotId === item.shotId);
      if (occurrence.takeId && !takes?.takes.some(take => take.id === occurrence.takeId)) {
        return { required: item, error: `指定出镜的版本已不存在，无法核对${cueName(item.kind)}。` } as const;
      }
      const takeId = occurrence.takeId ?? takes?.activeId;
      takeName = takes?.takes.find(take => take.id === takeId)?.name;
      appearance = { sequenceId: sequence.id, occurrenceId: occurrence.id, ...(takeId && { takeId }) };
    }
    const shot = span?.shot ?? sourceShot;
    const describeChecked = (name?: string) => describe?.(index, {
      shotName: shot.name.slice(0, 120), ...(span && { occurrence: span.index + 1 }),
      ...(takeName && { takeName: takeName.slice(0, 120) }), ...(name?.trim() && { cueName: name.trim().slice(0, 48) }),
    });
    if (item.kind === 'action') {
      const event = shot.timelineEvents.find(row => row.id === item.id && row.type === 'character-action');
      describeChecked(event?.type === 'character-action' ? event.name : undefined);
      if (!event || event.type !== 'character-action' || event.weight === 0 || event.startMs >= Math.min(event.endMs, shot.durationMs)) {
        return { required: item, error: '必要动作不存在于本段正式时间轴。' } as const;
      }
      const endMs = Math.min(event.endMs, shot.durationMs);
      if (span && (event.startMs < span.sourceInMs || endMs > span.sourceOutMs)) {
        return { required: item, error: '必要动作不在所选出镜的完整保留区间内。' } as const;
      }
      return { required: item, startMs: event.startMs, endMs, ...(appearance && { appearance }) };
    }
    const line = item.kind === 'dialogue' ? shot.dialogues.find(row => row.id === item.id) : undefined;
    const clipId = item.kind === 'dialogue' ? line?.audioClipId : item.id;
    const clip = clipId && shot.audioClips.find(row => row.id === clipId &&
      row.role === (item.kind === 'dialogue' ? 'dialogue' : 'sfx'));
    describeChecked(line?.text ?? (item.kind === 'sound' && clip ? clip.name : undefined));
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
      if (span && parts.some(({ clip, asset, startMs: from, endMs: to }) =>
        from < endMs && to > startMs && !audibleEditorialCue(view, span!, 'dialogue', clip.id, asset.id,
          Math.max(from, startMs), Math.min(to, endMs)))) return { required: item, error: inaudibleCue } as const;
      return { required: item, startMs, endMs, ...(appearance && { appearance }), audioParts: parts.map(({ clip, asset }) => ({
        id: asset.id, sha256: asset.sha256!, clipId: clip.id, startMs: clip.startMs, endMs: clip.endMs, sourceStartMs: clip.offsetMs,
      })) };
    }
    const asset = clip && project.assets.find(row => row.id === clip.assetId);
    if (!clip || clip.muted || clip.volume <= 0 || !asset || asset.kind !== 'audio' || !asset.sha256 || !asset.durationMs) {
      return { required: item, error: item.kind === 'dialogue' ? '必要对白没有可核验的同期录音。' : '指定音效没有可核验的音源。' } as const;
    }
    const startMs = Math.max(clip.startMs, line?.startMs ?? 0);
    const endMs = Math.min(clip.endMs, clip.startMs + asset.durationMs - clip.offsetMs, line?.endMs ?? shot.durationMs, shot.durationMs);
    if (endMs <= startMs || line && (startMs > line.startMs || endMs < line.endMs)) {
      return { required: item, error: '必要录音没有覆盖所选表演时段。' } as const;
    }
    if (span && !audibleEditorialCue(view, span, clip.role === 'dialogue' ? 'dialogue' : 'sfx', clip.id, asset.id, startMs, endMs)) {
      return { required: item, error: inaudibleCue } as const;
    }
    return { required: item, startMs, endMs, ...(appearance && { appearance }), audio: {
      id: asset.id, sha256: asset.sha256, clipId: clip.id,
      sourceStartMs: clip.offsetMs + startMs - clip.startMs, sourceEndMs: clip.offsetMs + endMs - clip.startMs,
    } };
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
