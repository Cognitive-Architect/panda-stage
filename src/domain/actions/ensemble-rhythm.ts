import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { EnsembleRhythmSelectionSchema, type EnsembleRhythmSelection } from '../models/ensembleRhythm';
import type { Project } from '../models/project';
import { SHOT_TIMELINE_MARKER_LIMIT } from '../models/shot';
import { setEffectMarker } from '../services/EffectCueService';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';

type Mark = { sourceMarkerId: string; label: string; sourceFrame: number; targetFrame: number; timeMs: number };
type Blocker = { code: 'invalid-source-clock' | 'invalid-lock' | 'target-too-short' | 'marker-conflict' | 'marker-capacity'; message: string };
type Candidate = { marks: Mark[]; lockedIntervals: { fromMarkerId: string; toMarkerId: string; frames: number }[] };

function distribute(gaps: readonly number[], fixed: ReadonlySet<number>, targetFrames: number): number[] | null {
  const min = gaps.reduce((sum, frames, index) => sum + (fixed.has(index) ? frames : 1), 0);
  const adjustable = gaps.length - fixed.size;
  if (min > targetFrames || (!adjustable && min !== targetFrames)) return null;
  // Reserve each gap's first frame, then weight only the actual residual.
  // At the unchanged duration this returns every authored gap exactly.
  const residual = gaps.reduce((sum, frames, index) => sum + (fixed.has(index) ? 0 : frames - 1), 0);
  const free = residual || adjustable;
  let cumulative = 0, prior = 0;
  return gaps.map((frames, index) => {
    if (fixed.has(index)) return frames;
    cumulative += residual ? frames - 1 : 1;
    // Round cumulative ideal allocations once. Integer arithmetic keeps the
    // total exact even for fractional frame milliseconds and evenly tied gaps.
    const next = Number((2n * BigInt(cumulative) * BigInt(targetFrames - min) + BigInt(free)) / (2n * BigInt(free)));
    const apportioned = 1 + next - prior;
    prior = next;
    return apportioned;
  });
}

function markerIdentity(project: Project, shotId: string, recipeId: string, dialogueId: string, sourceMarkerId: string) {
  const hex = bytesToHex(sha256(JSON.stringify(['ensemble-rhythm-marker-v1', project.id, shotId, recipeId, dialogueId, sourceMarkerId])));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const markerName = (recipeName: string, label: string) => `${recipeName} · ${label}`.slice(0, 120);

/** Compute only the selected cue clocks, independent of marker publication. */
export function planEnsembleRhythmClock(project: Project, shotId: string, raw: EnsembleRhythmSelection) {
  const input = EnsembleRhythmSelectionSchema.parse(raw);
  const recipe = project.actionRecipes?.find(row => row.id === input.recipeId);
  const shot = project.shots.find(row => row.id === shotId);
  const dialogue = shot?.dialogues.find(row => row.id === input.targetDialogueId);
  if (!recipe?.ensemble || !shot || !dialogue) throw new Error('请选择现有配方和目标镜头中的确切对白。');
  const { fps } = project;
  const sourceEndFrame = frameIndexForTimeMs(input.sourceDurationMs, fps);
  const start = frameIndexForTimeMs(dialogue.startMs, fps), end = frameIndexForTimeMs(dialogue.endMs, fps);
  const first = frameTimeMs(start, fps) < dialogue.startMs ? start + 1 : start;
  const last = frameTimeMs(end, fps) > dialogue.endMs ? end - 1 : end;
  const marks = recipe.ensemble.markers.filter(row => input.markerIds.includes(row.id))
    .map(row => ({ ...row, sourceFrame: frameIndexForTimeMs(row.offsetMs, fps) }))
    .sort((a, b) => a.sourceFrame - b.sourceFrame);
  const report = { targetDialogueId: dialogue.id, targetRange: { startMs: dialogue.startMs, endMs: dialogue.endMs },
    sourceDurationMs: input.sourceDurationMs, targetGrid: { firstFrame: first, lastBoundaryFrame: last },
    mode: 'timing-markers-only' as const };
  const blocked = (blocker: Blocker, withoutLocks?: Candidate) => ({ ...report, canApply: false as const, blockers: [blocker],
    ...(withoutLocks ? { withoutLocks } : {}) });
  if (marks.length !== input.markerIds.length || marks.some((row, index) => row.offsetMs >= input.sourceDurationMs ||
      row.sourceFrame >= sourceEndFrame || row.sourceFrame === marks[index - 1]?.sourceFrame)) {
    return blocked({ code: 'invalid-source-clock', message: '所选同步点不在指定原节奏范围、已失效，或落在同一帧。' });
  }
  const points = [...new Set([0, ...marks.map(row => row.sourceFrame), sourceEndFrame])];
  const gaps = points.slice(1).map((frame, index) => frame - points[index]!);
  const fixed = new Set<number>();
  const kept: Candidate['lockedIntervals'] = [];
  const map = new Map(marks.map(row => [row.id, row]));
  const adapt = (locks: ReadonlySet<number>, intervals: Candidate['lockedIntervals']): Candidate | null => {
    const widths = distribute(gaps, locks, last - first);
    if (!widths) return null;
    let total = first;
    const clocks = new Map([[0, first]]);
    widths.forEach((width, index) => { total += width; clocks.set(points[index + 1]!, total); });
    return { marks: marks.map(row => {
      const targetFrame = clocks.get(row.sourceFrame)!;
      return { sourceMarkerId: row.id, label: row.label, sourceFrame: row.sourceFrame, targetFrame, timeMs: frameTimeMs(targetFrame, fps) };
    }), lockedIntervals: intervals };
  };
  for (const lock of input.lockedIntervals) {
    const from = map.get(lock.fromMarkerId)?.sourceFrame, to = map.get(lock.toMarkerId)?.sourceFrame;
    const gap = from === undefined ? -1 : points.indexOf(from);
    if (gap < 0 || from === undefined || to === undefined || points[gap + 1] !== to || fixed.has(gap)) {
      return blocked({ code: 'invalid-lock', message: '每次只锁两个相邻的已选同步点，按原顺序列出且不要重复。' });
    }
    fixed.add(gap);
    kept.push({ ...lock, frames: to - from });
  }
  const selected = adapt(fixed, kept);
  if (!selected) return blocked({ code: 'target-too-short', message: '目标对白帧数不足，不能同时保留锁定的间隔与其他节拍顺序。' },
    fixed.size ? adapt(new Set(), []) ?? undefined : undefined);
  return { ...report, canApply: true as const, blockers: [], ...selected };
}

/** Remap selected cue times for native marker publication; no source content is instantiated. */
export function planEnsembleRhythm(project: Project, shotId: string, raw: EnsembleRhythmSelection) {
  const input = EnsembleRhythmSelectionSchema.parse(raw);
  const clock = planEnsembleRhythmClock(project, shotId, input);
  if (!clock.canApply) return clock;
  const { marks, lockedIntervals, ...report } = clock;
  const recipe = project.actionRecipes!.find(row => row.id === input.recipeId)!;
  const shot = project.shots.find(row => row.id === shotId)!;
  const blocked = (blocker: Blocker) => ({ ...report, canApply: false as const, blockers: [blocker] });
  const colliding = marks.find(row => {
    const id = markerIdentity(project, shotId, recipe.id, input.targetDialogueId, row.sourceMarkerId);
    const name = markerName(recipe.name, row.label);
    const old = shot.timelineMarkers?.find(marker => marker.id === id);
    return (old && (old.name !== name || old.timeMs !== row.timeMs || old.footContact)) ||
      shot.timelineMarkers?.some(marker => marker.id !== id && marker.name === name && marker.timeMs === row.timeMs);
  });
  if (colliding) return blocked({ code: 'marker-conflict', message: `「${colliding.label}」已有同名同时间标记，或上次采纳的标记已被调整。原标记未改动。` });
  const markers = shot.timelineMarkers ?? [];
  const present = new Set(markers.map(marker => marker.id));
  const newMarkers = marks.filter(row => !present.has(
    markerIdentity(project, shotId, recipe.id, input.targetDialogueId, row.sourceMarkerId))).length;
  const availableSlots = SHOT_TIMELINE_MARKER_LIMIT - markers.length;
  if (newMarkers > availableSlots) return { ...blocked({ code: 'marker-capacity',
    message: `本镜只剩 ${availableSlots} 个标记位置，本次需新增 ${newMarkers} 个。先少选几个节拍，已存在的标记不会重建。` }),
    newMarkers, availableSlots };
  return { ...report, canApply: true as const, blockers: [], marks, lockedIntervals };
}

export function applyEnsembleRhythm(project: Project, shotId: string, input: EnsembleRhythmSelection) {
  const plan = planEnsembleRhythm(project, shotId, input);
  if (!plan.canApply) return { project, plan, markerIds: [] };
  const recipe = project.actionRecipes!.find(row => row.id === input.recipeId)!;
  const shot = project.shots.find(row => row.id === shotId)!;
  let next = project;
  const markerIds = plan.marks.map(row => {
    const id = markerIdentity(project, shotId, recipe.id, plan.targetDialogueId, row.sourceMarkerId);
    if (shot.timelineMarkers?.some(marker => marker.id === id)) return id;
    const added = setEffectMarker(next, shotId, { name: markerName(recipe.name, row.label), timeMs: row.timeMs }, () => id);
    next = added.project;
    return added.marker.id;
  });
  return { project: next, plan, markerIds };
}
