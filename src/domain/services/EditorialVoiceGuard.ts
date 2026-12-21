import { resolveCompositionDialogues } from '../composition-playback';
import { occurrenceId } from '../composition-audio-occurrences';
import { isNarratorDialogue } from '../models/dialogue';
import type { EditorialSubtitle } from '../models/editorialPresentation';
import type { EditorialVoiceGuard } from '../models/editorialSequence';
import type { Project } from '../models/project';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialMixClips } from '../selectors/editorialMix';
import { resolveEditorialVoices } from '../selectors/editorialSpeech';
import { crosscutCaptionVisualInputs } from './EditorialPresentationService';
import { buildDialogueSubtitleCues, resolveDialogueSubtitleStyle } from '../../shared/preview/dialogue-subtitle';

const interval = (startMs: number, endMs: number) => `${startMs}–${endMs} ms`;

function inspect(project: Project, sequenceId: string, selection: EditorialVoiceGuard) {
  const view = editorialView(project, sequenceId);
  const sequence = editorialSequence(view)!;
  const { spans } = editorialClock(view);
  const span = spans.find(row => row.occurrence?.id === selection.occurrenceId);
  if (!span?.occurrence || span.occurrence.exchange?.gap || span.reverse || span.rate !== 1)
    throw new Error('原声锁只支持指定的正放原速出镜，不支持占位。');
  const line = span.shot.dialogues.find(row => row.id === selection.dialogueId);
  if (!line || line.voiceSplice || line.audioClipId !== selection.clipId || span.shot.dialogues.some(row => row !== line &&
      (row.audioClipId === selection.clipId || row.voiceSplice?.clips.some(clip => clip.id === selection.clipId))))
    throw new Error('指定对白没有一份独占的原生录音；不猜测换声或拼接来源。');
  const native = resolveDialogueVoice(span.shot, line, id => view.assets.find(row => row.id === id));
  if (!native || native.clip.muted || native.asset.metadata?.status === 'error' || native.asset.durationMs === undefined ||
      !native.asset.sha256 || native.endMs !== native.clip.endMs)
    throw new Error('原录音没有完整可核对的已登记源区间，未采用画面改动。');

  const resolvedId = occurrenceId(selection.occurrenceId, [], selection.clipId);
  const mix = editorialMixClips(view) ?? [];
  const rows = mix.filter(row => row.id === resolvedId || row.mixSourceClipId === resolvedId);
  const clip = rows[0];
  const expectedSourceEnd = native.clip.offsetMs + native.clip.endMs - native.clip.startMs;
  if (rows.length !== 1 || !clip || clip.id !== resolvedId || clip.role !== 'dialogue' || clip.assetId !== native.asset.id ||
      clip.offsetMs !== native.clip.offsetMs || clip.endMs - clip.startMs !== native.clip.endMs - native.clip.startMs) {
    const actual = clip && rows.length === 1 ? interval(clip.offsetMs, clip.offsetMs + clip.endMs - clip.startMs) : '无唯一连续音段';
    throw new Error(`剪切会截断、静音或拆分指定原声。应保留源 ${interval(native.clip.offsetMs, expectedSourceEnd)}，当前为${actual}；原剪法未改。`);
  }
  const recordingAssets = new Set(view.assets.flatMap(row => row.kind === 'audio' && row.sha256 === native.asset.sha256 ? [row.id] : []));
  const sourceEnd = clip.offsetMs + clip.endMs - clip.startMs;
  const duplicate = mix.find(row => row !== clip && recordingAssets.has(row.assetId) && row.startMs < clip.endMs && clip.startMs < row.endMs &&
      row.offsetMs < sourceEnd && clip.offsetMs < (row.sourceEndMs ?? row.offsetMs + (row.endMs - row.startMs) * (row.playbackRate ?? 1)));
  if (duplicate) {
    const overlap = interval(Math.max(clip.startMs, duplicate.startMs), Math.min(clip.endMs, duplicate.endMs));
    throw new Error(`作品 ${overlap}的同一录音样本会重复混入；原剪法未改。`);
  }

  const expectedSubtitle = occurrenceId(selection.occurrenceId, [], line.id);
  const hasSequenceCaptions = sequence.subtitleCues !== undefined;
  if (hasSequenceCaptions && !line.subtitleHidden && !selection.subtitleCueId)
    throw new Error('本序列已有显式字幕；请点名要保护的那一条。');
  if (!hasSequenceCaptions && selection.subtitleCueId && selection.subtitleCueId !== expectedSubtitle)
    throw new Error('选定字幕不属于这次出镜和对白。');
  const cueId = selection.subtitleCueId ?? expectedSubtitle;
  let cue: EditorialSubtitle | undefined;
  let nativeCaption: { revealMs?: number; atSourceOffsetMs: number; style: ReturnType<typeof resolveDialogueSubtitleStyle> } | undefined;
  if (hasSequenceCaptions) {
    cue = sequence.subtitleCues?.find(row => row.id === cueId);
    if (cue) {
      const { startMs, endMs } = cue;
      // A named lock requires exclusive picture coverage even when the
      // sequence caption itself can render above the transition.
      const overlapping = spans.find(row => row.transitionMs > 0 && startMs < row.startMs + row.transitionMs && row.startMs < endMs);
      if (overlapping) throw new Error(`指定字幕 ${interval(startMs, endMs)} 与转场 ${interval(overlapping.startMs,
        overlapping.startMs + overlapping.transitionMs)} 重叠；原剪法未改。`);
    }
  } else {
    const local = buildDialogueSubtitleCues(resolveCompositionDialogues(view, span.shot)).find(row => row.id === line.id);
    const followed = crosscutCaptionVisualInputs(view)?.find(row => row.followsVoice && row.row.id === cueId);
    if (followed) {
      cue = followed.row;
      const localStart = span.startMs + Math.max(0, (local?.startMs ?? span.sourceInMs) - span.sourceInMs);
      const localEnd = span.startMs + Math.min(span.sourceOutMs, local?.endMs ?? span.sourceInMs) - span.sourceInMs;
      const overlapping = (start: number, end: number) => start < end &&
        spans.some(row => row.transitionMs > 0 && start < row.startMs + row.transitionMs && row.startMs < end);
      // A named strict lock still cannot make a transition promise about
      // a caption on either its original stage clock or its moved clock.
      if (overlapping(localStart, localEnd))
        throw new Error(`指定的镜头原生字幕 ${interval(localStart, localEnd)} 进入转场；原剪法未改。`);
      if (overlapping(cue.startMs, cue.endMs))
        throw new Error(`指定字幕 ${interval(cue.startMs, cue.endMs)} 与转场重叠；原剪法未改。`);
      if (cue.startMs !== clip.startMs || cue.endMs !== clip.endMs)
        throw new Error('指定的随声字幕不能完整覆盖这份原声；原剪法未改。');
      nativeCaption = { revealMs: followed.textClock.revealMs, atSourceOffsetMs: 0, style: followed.style };
    } else if (local) {
      const localStart = Math.max(local.startMs, span.sourceInMs), localEnd = Math.min(local.endMs, span.sourceOutMs);
      if (localEnd > localStart) {
        const startMs = span.startMs + localStart - span.sourceInMs, endMs = span.startMs + localEnd - span.sourceInMs;
        // Native fallback is rendered on each shot's own stage. Do not equate
        // a source-derived SRT interval with its coverage through a transition.
        const primaryStart = span.startMs + span.transitionMs;
        const primaryEnd = Math.min(span.endMs, spans[span.index + 1]?.startMs ?? span.endMs);
        if (startMs < primaryStart || endMs > primaryEnd)
          throw new Error(`指定的镜头原生字幕 ${interval(startMs, endMs)} 进入转场，独占画面仅 ${interval(primaryStart, primaryEnd)}；原剪法未改。`);
        cue = { id: expectedSubtitle, text: local.text, startMs, endMs, styleId: local.styleId, anchorY: line.subtitleAnchorY };
        nativeCaption = { revealMs: local.revealMs, atSourceOffsetMs: localStart - local.startMs,
          style: resolveDialogueSubtitleStyle(view.subtitleStyles, span.shot, line, view.characters) };
      }
    }
  }
  if ((!line.subtitleHidden || selection.subtitleCueId) && (!cue || cue.startMs >= clip.endMs || clip.startMs >= cue.endMs))
    throw new Error(`无法核对与作品音段 ${interval(clip.startMs, clip.endMs)} 重叠的指定字幕；原剪法未改。`);
  const characterLayer = resolveDialogueSpeakerLayer(span.shot, line, id => span.shot.layers.some(layer => layer.id === id && layer.visible));
  if (!isNarratorDialogue(line) && (!line.characterId || !characterLayer))
    throw new Error('角色没有可核对的唯一画内说话实例；原剪法未改。');
  const speaker = isNarratorDialogue(line) ? { kind: 'narrator' as const }
    : { kind: 'character' as const, characterId: line.characterId!, layerId: characterLayer!.id };
  return {
    shotId: span.shot.id, takeId: span.occurrence.takeId, speaker,
    recording: { clip, sha256: native.asset.sha256 }, cue, nativeCaption,
    subtitleOrigin: cue ? hasSequenceCaptions ? 'selected-sequence-cue' as const : 'native-dialogue' as const : 'hidden' as const,
  };
}

type Window = { startMs: number; endMs: number };

function uncovered({ startMs, endMs }: Window, sorted: readonly Window[]) {
  const result: Window[] = [];
  for (const range of sorted) {
    if (range.endMs <= startMs) continue;
    if (range.startMs >= endMs) break;
    if (range.startMs > startMs) result.push({ startMs, endMs: range.startMs });
    startMs = range.endMs;
    if (startMs >= endMs) break;
  }
  if (startMs < endMs) result.push({ startMs, endMs });
  return result;
}

/** Ordinary recuts must surface newly lost source samples from a still
 * selected native crosscut voice. Changing a take or removing the entire
 * occurrence is a separate, already explicit decision. */
export function crosscutVoiceTrimImpact(before: Project, after: Project, sequenceId: string) {
  const oldSequence = editorialSequence(before, sequenceId), nextSequence = editorialSequence(after, sequenceId);
  if (!oldSequence || !nextSequence) return;
  // Compare the same recordings when either adding or resetting an offset.
  const tracked = new Set([...oldSequence.occurrences, ...nextSequence.occurrences]
    .filter(row => row.dialogueOffsetMs).map(row => row.id));
  if (!tracked.size) return;
  const nextById = new Map(nextSequence.occurrences.map(row => [row.id, row]));
  const oldView = editorialView(before, sequenceId);
  const old = resolveEditorialVoices(oldView, tracked);
  if (!old.size) return;
  const current = resolveEditorialVoices(editorialView(after, sequenceId), tracked);
  const details: string[] = [];
  let canAccept = true;
  for (const { occurrence, shot, index } of editorialClock(oldView).spans) {
    if (!occurrence || !tracked.has(occurrence.id)) continue;
    const next = nextById.get(occurrence.id);
    if (next?.shotId !== occurrence.shotId || next.takeId !== occurrence.takeId) continue;
    for (const line of shot.dialogues) {
      if (!line.audioClipId) continue;
      const id = occurrenceId(occurrence.id, [], line.audioClipId);
      const a = old.get(id), b = current.get(id);
      if (!a) continue;
      const audible = uncovered(a, a.silent);
      if (!audible.length) continue;
      const label = `「${shot.name}」第 ${index + 1} 次出镜 · ${line.text}`;
      if (!b || a.assetId !== b.assetId) {
        canAccept = false;
        details.push(`${label}：无法核对改切后的原声（原作品时间 ${interval(a.startMs, a.endMs)}）`);
        continue;
      }
      // Align the same source samples on the old work clock. A gain
      // envelope can remove just the middle, even with unchanged endpoints.
      const shift = (a.startMs - a.sourceStartMs) - (b.startMs - b.sourceStartMs);
      const kept = uncovered(b, b.silent).map(({ startMs, endMs }) => ({ startMs: startMs + shift, endMs: endMs + shift }));
      const missing = audible.flatMap(range => uncovered(range, kept)).map(range => interval(range.startMs, range.endMs));
      if (missing.length) details.push(`${label}：裁掉原作品时间 ${missing.join('、')}`);
    }
  }
  return details.length ? { canAccept, message: ['改切影响以下跨镜原声：', ...details, '原剪法未改。'].join('\n') } : undefined;
}

/** A transaction precondition, not a persisted global edit lock or alternate mixer. */
export function assertEditorialVoicePreserved(before: Project, after: Project, sequenceId: string, selection: EditorialVoiceGuard) {
  const previous = inspect(before, sequenceId, selection);
  const next = inspect(after, sequenceId, selection);
  if (previous.shotId !== next.shotId || previous.takeId !== next.takeId ||
      stableReceiptJson(previous.speaker) !== stableReceiptJson(next.speaker))
    throw new Error('指定原声的镜头、演法或说话人已变化；原剪法未改。');
  const { clip } = previous.recording;
  if (stableReceiptJson(previous.recording) !== stableReceiptJson(next.recording)) {
    const incoming = next.recording.clip;
    throw new Error(`指定原声的作品时间、源区间或音量会变化。作品时间：${interval(clip.startMs, clip.endMs)} → ${interval(incoming.startMs, incoming.endMs)}；原剪法未改。`);
  }
  if (previous.subtitleOrigin !== next.subtitleOrigin || stableReceiptJson(previous.cue) !== stableReceiptJson(next.cue) ||
      stableReceiptJson(previous.nativeCaption) !== stableReceiptJson(next.nativeCaption)) {
    const captionRange = (cue: typeof previous.cue) => cue ? interval(cue.startMs, cue.endMs) : '无字幕';
    throw new Error(`剪辑会改变指定字幕（${captionRange(previous.cue)} → ${captionRange(next.cue)}）；原剪法未改。`);
  }
  const cue = previous.cue;
  return { occurrenceId: selection.occurrenceId, shotId: previous.shotId, dialogueId: selection.dialogueId,
    clipId: selection.clipId, assetId: clip.assetId, speaker: previous.speaker, startMs: clip.startMs, endMs: clip.endMs,
    sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + clip.endMs - clip.startMs,
    subtitle: { origin: previous.subtitleOrigin, ...(cue && { id: cue.id, startMs: cue.startMs, endMs: cue.endMs }) },
  };
}
