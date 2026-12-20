import { effectDriverTime, type EffectRetimeAudioPolicy } from '../models/effectCue';
import type { Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../timeline/frame-grid';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { shotTakeOverrides } from './RehearsalChanges';

type Input = { sequenceId: string; occurrenceId: string; cueId: string; deltaFrames: number; audioPolicy?: EffectRetimeAudioPolicy };

export function planEditorialCueRetime(project: Project, input: Input, createId = () => crypto.randomUUID()) {
  const sequence = editorialSequence(project, input.sequenceId);
  const clock = editorialClock(editorialView(project, input.sequenceId));
  const span = clock.spans.find(row => row.occurrence?.id === input.occurrenceId);
  const picked = span?.occurrence;
  const original = project.shots.find(row => row.id === picked?.shotId);
  if (!sequence || !span || !picked || !original) throw new Error('未找到指定出镜；不按源镜自动选择。');
  assertShotEditable(project, original.id);
  const existing = project.shotTakes?.find(row => row.shotId === original.id);
  if (picked.takeId && !existing?.takes.some(take => take.id === picked.takeId))
    throw new Error('已选演法不可用；不改用源镜。');
  if (sequence.reveals?.some(reveal => [reveal.happens, ...reveal.knowledge.map(row => row.at),
    ...reveal.reactions.map(row => row.at), ...reveal.evidence.map(row => row.at)].some(point =>
      point.kind === 'driver' && point.occurrenceId === picked.id)))
    throw new Error('所选出镜已有观众信息接点，请用原接点编辑入口。');
  if (span.reverse || picked.rehearsalDraft || picked.selectionReasonTakeId || sequence.cameraCut || span.shot.sharedSceneLink)
    throw new Error('反放、关联演法、机位对照或共享场景需用其原编辑入口。');
  if (!Number.isSafeInteger(input.deltaFrames) || Math.abs(input.deltaFrames) > 240 || !input.deltaFrames)
    throw new Error('请输入非零的作品编辑帧偏移（最多 240 帧）。');
  const cue = span.shot.effectCues?.find(row => row.id === input.cueId);
  const fromMs = cue && effectDriverTime(span.shot, cue.driver);
  const inside = (time: number) => time >= span.sourceInMs && time < span.sourceOutMs;
  if (!cue || fromMs === undefined || !inside(fromMs)) throw new Error('接点不在所选出镜的裁切范围内。');
  const sample = (frame: number) => exportFrameTimeMs(frame, project.fps);
  const sourceAt = (frame: number) => editorialSourceTime(span, sample(frame));
  const sole = (frame: number) => frame >= 0 && sample(frame) >= span.startMs && sample(frame) < span.endMs &&
    !clock.spans.some(other => other !== span && sample(frame) >= other.startMs && sample(frame) < other.endMs);
  let fromFrame = exportFrameIndexAtOrAfter(editorialTimeForSource(span, fromMs), project.fps);
  // Millisecond rounding in the native source clock can move a boundary across a nominal sample.
  while (fromFrame > 0 && sample(fromFrame - 1) >= span.startMs && sourceAt(fromFrame - 1) >= fromMs) fromFrame--;
  while (sample(fromFrame) < span.endMs && sourceAt(fromFrame) < fromMs) fromFrame++;
  const toFrame = fromFrame + input.deltaFrames;
  if (!sole(fromFrame) || !sole(toFrame)) throw new Error('成片帧越过切点或落在转场重叠内；原演法保留。');
  const toMs = sourceAt(toFrame);
  if (!inside(toMs) || toMs === fromMs || toFrame > 0 && sample(toFrame - 1) >= span.startMs && sourceAt(toFrame - 1) >= toMs)
    throw new Error('目标成片帧不能单独映射为新的接点；原演法保留。');
  const working = span.shot === original ? project : { ...project,
    shots: project.shots.map(row => row.id === original.id ? span.shot : row) };
  const native = planEffectCueRetime(working, original.id, input.cueId, toMs, input.audioPolicy);
  if (native.receipt.conflicts.length || !native.receipt.changed)
    throw new Error(native.receipt.conflicts[0] ?? '原生接点未改变。');
  const alternate = native.project.shots.find(row => row.id === original.id)!;
  const soleStart = span.startMs + span.transitionMs;
  const soleEnd = Math.min(span.endMs, clock.spans[span.index + 1]?.startMs ?? span.endMs);
  // Any source millisecond also sampled on either overlap's side is not exclusively owned.
  const sourceMin = soleStart === span.startMs ? span.sourceInMs : editorialSourceTime(span, soleStart - 1) + 1;
  const sourceMax = soleEnd === span.endMs ? span.sourceOutMs : editorialSourceTime(span, soleEnd);
  const exclusive = (entry: { startMs: number; endMs: number }) =>
    entry.startMs >= sourceMin && entry.startMs < sourceMax && entry.endMs <= sourceMax;

  const windowsSafe = <T extends { id: string; startMs: number; endMs: number }>(before: readonly T[], after: readonly T[]) => {
    if (before.length !== after.length) return false;
    const byId = new Map(after.map(row => [row.id, row]));
    return before.every(prior => {
      const next = byId.get(prior.id);
      return !!next && (stableReceiptJson(prior) === stableReceiptJson(next) || exclusive(prior) && exclusive(next));
    });
  };
  // Only event/marker/audio timing for this slice; separate layer/attachment/camera work has its own scope.
  if (stableReceiptJson(alternate.layers) !== stableReceiptJson(span.shot.layers) ||
      stableReceiptJson(alternate.camera) !== stableReceiptJson(span.shot.camera) ||
      !windowsSafe(span.shot.timelineEvents, alternate.timelineEvents) || !windowsSafe(span.shot.audioClips, alternate.audioClips))
    throw new Error('关联内容越过裁切／转场独占范围，或需单独调整图层、挂接或相机；原演法保留。');
  const set = existing ?? { shotId: original.id, activeId: createId(), takes: [] };
  const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const takeId = createId();
  const label = '接点改时 · 第 ' + (span.index + 1) + ' 段';
  let name = label;
  for (let i = 2; takes.some(row => row.name === name); i++) name = label + ' ' + i;
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id),
    { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(original, alternate) }] }] };
  const result = saveEditorialSequence(withTake, { ...sequence,
    occurrences: sequence.occurrences.map(row => row.id === picked.id ? { ...row, takeId } : row) });
  return { project: result, takeId, receipt: { ...native.receipt, sequenceId: sequence.id, occurrenceId: picked.id, shotId: original.id,
    fromFrame, toFrame, frameClock: 'project-editing' as const, fps: project.fps, rate: span.rate, previousTakeId: picked.takeId ?? null } };
}
