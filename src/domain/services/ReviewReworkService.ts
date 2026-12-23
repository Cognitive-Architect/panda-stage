import { audioClipDurationMs } from '../audio-contract';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { effectDriverTime, type EffectCue, type EffectRetimeAudioPolicy } from '../models/effectCue';
import type { Project } from '../models/project';
import type { ReviewMark } from '../models/reviewMark';
import type { Shot } from '../models/shot';
import { editorialClock, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../selectors/editorialTiming';
import { exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { AudioClipService } from './AudioClipService';
import { editingFrameForSource, planEditorialCueRetime, resolveOccurrenceExclusiveBounds } from './EditorialCueRetimeService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { shotTakeOverrides } from './RehearsalChanges';
import {
  resolveStagePickOccurrence,
  type StagePickOccurrence,
  type StagePickOccurrenceLocation,
} from './StagePickService';

export interface ReviewReworkItem {
  readonly kind: 'layer' | 'event' | 'audio' | 'music' | 'locked-audio' | 'parent-key' | 'camera-key' | 'adjacent-shot' | 'manual-position' | 'contact';
  readonly id?: string;
  readonly label: string;
  readonly beforeMs?: number;
  readonly afterMs?: number;
  readonly atMs?: number;
  readonly reason?: string;
}

export interface ReviewReworkConflict {
  readonly scope: 'mark' | 'occurrence' | 'cue' | 'action' | 'audio' | 'layer';
  readonly targetId?: string;
  readonly label: string;
  /** Plain creator-facing action description (safe for UI alerts). */
  readonly actionLabel: string;
  readonly message: string;
  readonly independentAllowed: boolean;
}

export interface ReviewReworkIndependentOption {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly audioPolicy?: EffectRetimeAudioPolicy;
  readonly standaloneAudioMove?: {
    readonly clipId: string;
    readonly startMs: number;
  };
}

export type ReviewReworkSuggestedCommand =
  | {
      readonly name: 'effects.retime';
      readonly shotId: string;
      readonly cueId: string;
      readonly targetTimeMs: number;
      readonly audioPolicy?: EffectRetimeAudioPolicy;
    }
  | {
      readonly name: 'editorial.cue-retime';
      readonly sequenceId: string;
      readonly occurrenceId: string;
      readonly cueId: string;
      readonly deltaFrames: number;
      readonly audioPolicy?: EffectRetimeAudioPolicy;
    }
  | {
      readonly name: 'audio.edit';
      readonly shotId: string;
      readonly clipId: string;
      readonly startMs: number;
      readonly sequenceId?: string;
      readonly occurrenceId?: string;
    };

export interface ReviewReworkPlan {
  readonly status: 'ready' | 'partial-conflict' | 'blocked';
  readonly shotId: string;
  readonly markId: string;
  readonly layerId?: string;
  readonly layerName?: string;
  readonly occurrence?: StagePickOccurrence;
  readonly cueId?: string;
  readonly fps: number;
  readonly deltaFrames: number;
  readonly deltaMs: number;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly takeId?: string;
  readonly manualLandingPreserved: boolean;
  readonly moving: ReviewReworkItem[];
  readonly preserved: ReviewReworkItem[];
  readonly conflicts: ReviewReworkConflict[];
  readonly independentOptions: ReviewReworkIndependentOption[];
  readonly adjacentContext: {
    readonly previousShotId?: string;
    readonly nextShotId?: string;
    readonly fullProjectPreview: boolean;
    readonly previewWindow: { readonly startMs: number; readonly endMs: number };
    /** Timestamp in the project editing clock (for full-sequence / multi-shot previews). */
    readonly projectPreviewStartMs: number;
  };
  readonly suggestedCommand?: ReviewReworkSuggestedCommand;
  readonly project: Project;
}

export interface ReviewReworkInput {
  readonly shotId: string;
  readonly markId: string;
  readonly textOverride?: string;
  readonly deltaFrames?: number;
  readonly cueId?: string;
  readonly audioPolicy?: EffectRetimeAudioPolicy;
  readonly standaloneAudioMove?: {
    readonly clipId: string;
    readonly startMs: number;
  };
  readonly location?: Partial<StagePickOccurrenceLocation>;
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseChineseOrArabicPositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 240 ? parsed : null;
  }
  if (!trimmed) return null;
  if (trimmed === '十') return 10;
  const match = /^(?:([一二两三四五六七八九])百)?(?:([一二两三四五六七八九])?十)?([零一二两三四五六七八九])?$/u.exec(trimmed);
  if (!match) return null;
  const [, hundreds, tens, ones] = match;
  let total = 0;
  if (hundreds) total += (CHINESE_DIGITS[hundreds] ?? 0) * 100;
  if (tens) total += (CHINESE_DIGITS[tens] ?? 0) * 10;
  else if (trimmed.includes('十')) total += 10;
  if (ones) total += CHINESE_DIGITS[ones] ?? 0;
  return total > 0 && total <= 240 ? total : null;
}

/** Parse explicit frame-shift wording (e.g. "晚三帧", "延后 3 帧", "提前两帧"). Returns null instead of guessing. */
export function parseReworkDelayFrames(text: string): number | null {
  const match = /(晚|延后|推迟|慢|滞后|早|提前|快)\s*([零一二两三四五六七八九十百\d]+)\s*帧/u.exec(text);
  if (!match) return null;
  const [, verb, amountRaw] = match;
  const magnitude = parseChineseOrArabicPositiveInt(amountRaw!);
  if (magnitude === null) return null;
  const negative = verb === '早' || verb === '提前' || verb === '快';
  return negative ? -magnitude : magnitude;
}

function cueTouchesLayer(shot: Shot, cue: EffectCue, layerId: string): boolean {
  if (cue.sourceLayerId === layerId || cue.anchorLayerId === layerId) return true;
  if (cue.layerIds.includes(layerId)) return true;
  if (cue.parentKeys?.some((key) => key.layerId === layerId)) return true;
  if (cue.driver.kind === 'event' && shot.timelineEvents.some((ev) => ev.id === cue.driver.id && ev.layerId === layerId)) {
    return true;
  }
  return cue.eventIds.some((id) => shot.timelineEvents.some((ev) => ev.id === id && ev.layerId === layerId));
}

function matchCueForMark(shot: Shot, mark: ReviewMark, fps: number, explicitCueId?: string): {
  readonly cue?: EffectCue;
  readonly error?: string;
} {
  const cues = shot.effectCues ?? [];
  const layerId = mark.target?.layerId;
  const twoFrameWindowMs = Math.max(1, frameTimeMs(2, fps));
  const inMarkWindow = (timeMs: number) =>
    mark.range
      ? timeMs >= mark.range.startMs && timeMs < mark.range.endMs
      : Math.abs(timeMs - mark.timeMs) <= twoFrameWindowMs;
  if (explicitCueId) {
    const found = cues.find((row) => row.id === explicitCueId);
    if (!found) return { error: '找不到指定的声画关联接点。' };
    if (layerId && !cueTouchesLayer(shot, found, layerId)) {
      return { error: '指定的声画关联接点不属于当前批注目标图层。' };
    }
    const timeMs = effectDriverTime(shot, found.driver);
    if (timeMs === undefined) {
      return { error: '指定接点的驱动事件或标记已失效。' };
    }
    if (!inMarkWindow(timeMs)) {
      return { error: '指定的声画关联接点不在当前批注的时间范围内。' };
    }
    return { cue: found };
  }
  const candidateCues = layerId ? cues.filter((cue) => cueTouchesLayer(shot, cue, layerId)) : cues;
  if (candidateCues.length === 0) {
    return { error: '当前批注对象没有可改时的声画关联接点。' };
  }
  const timed = candidateCues.flatMap((cue) => {
    const timeMs = effectDriverTime(shot, cue.driver);
    if (timeMs === undefined) return [];
    return inMarkWindow(timeMs) ? [{ cue, timeMs, distance: Math.abs(timeMs - mark.timeMs) }] : [];
  });
  if (timed.length === 0) {
    return { error: '当前帧附近没有与批注对象匹配的动作／声音接点。' };
  }
  timed.sort((a, b) => a.distance - b.distance);
  if (timed.length > 1 && timed[0]!.distance === timed[1]!.distance) {
    return { error: `存在多个等近接点（${timed.map((row) => row.cue.name).join('、')}），请明确指定接点。` };
  }
  return { cue: timed[0]!.cue };
}

// Keep native clip positions intact. Only the reported delay belongs to the edited sequence.
function audioDelay(fromMs: number, toMs: number, fps: number, span?: EditorialSpan) {
  if (!span || span.rate === 1) {
    return { deltaMs: toMs - fromMs, deltaFrames: frameIndexForTimeMs(toMs, fps) - frameIndexForTimeMs(fromMs, fps) };
  }
  const position = (sourceMs: number) => {
    const frame = editingFrameForSource(span, sourceMs, fps);
    const sample = exportFrameTimeMs(frame, fps);
    const ms = sample < span.endMs && editorialSourceTime(span, sample) === sourceMs
      ? sample : editorialTimeForSource(span, sourceMs);
    return { frame, ms };
  };
  const start = position(fromMs);
  const end = position(toMs);
  return { deltaMs: end.ms - start.ms, deltaFrames: end.frame - start.frame };
}

function validateStandaloneAudioMove(
  project: Project,
  resolvedShot: Shot,
  mark: ReviewMark,
  fps: number,
  occurrence: StagePickOccurrence | undefined,
  move: { readonly clipId: string; readonly startMs: number },
  explicitCueId?: string,
): {
  readonly ok: true;
  readonly cue: EffectCue;
  readonly clip: Shot['audioClips'][number];
  readonly duration: number;
  readonly span?: EditorialSpan;
  readonly minStartMs: number;
  readonly maxStartMs: number;
} | {
  readonly ok: false;
  readonly scope: ReviewReworkConflict['scope'];
  readonly message: string;
  readonly label: string;
} {
  const cueMatch = matchCueForMark(resolvedShot, mark, fps, explicitCueId);
  if (!cueMatch.cue) {
    return { ok: false, scope: 'cue', label: mark.target?.name ?? '接点', message: cueMatch.error ?? '找不到可核对的声画关联接点。' };
  }
  const cue = cueMatch.cue;
  const clip = resolvedShot.audioClips.find((row) => row.id === move.clipId);
  if (!clip) {
    return { ok: false, scope: 'audio', label: '声音片段', message: '找不到要独立移动的声音片段。' };
  }
  if (!cue.audioClipIds.includes(clip.id)) {
    return { ok: false, scope: 'audio', label: clip.name, message: '该声音不属于当前批注关联的接点，不能通过本次返工移动。' };
  }
  if (clip.role === 'dialogue' || clip.role === 'bgm' || resolvedShot.dialogues.some((line) => line.audioClipId === clip.id)) {
    return { ok: false, scope: 'audio', label: clip.name, message: '对白与背景音乐受保护，不能通过本次返工独立移动。' };
  }
  if (!Number.isSafeInteger(move.startMs)) {
    return { ok: false, scope: 'audio', label: clip.name, message: '独立移音的目标时间必须是整数毫秒。' };
  }
  const duration = audioClipDurationMs(clip);
  let activeSpan: EditorialSpan | undefined;
  let minStartMs = 0;
  let maxStartMs = resolvedShot.durationMs - duration;
  if (occurrence) {
    try {
      const bounds = resolveOccurrenceExclusiveBounds(project, occurrence.sequenceId, occurrence.occurrenceId);
      const { sourceMin, sourceMax, span } = bounds;
      activeSpan = span;
      const cueMs = effectDriverTime(resolvedShot, cue.driver);
      if (cueMs === undefined || cueMs < sourceMin || cueMs >= sourceMax) {
        return { ok: false, scope: 'occurrence', label: cue.name,
          message: '关联动作已被剪掉或位于转场重叠处，请从保留该动作的出场移音。' };
      }
      if (clip.startMs < sourceMin || clip.startMs >= sourceMax || clip.endMs > sourceMax) {
        return {
          ok: false,
          scope: 'occurrence',
          label: clip.name,
          message: `原声音片段 [${clip.startMs}, ${clip.endMs}) ms 超出本次出镜独占范围 [${sourceMin}, ${sourceMax}) ms，无法独立移动。`,
        };
      }
      minStartMs = Math.max(minStartMs, sourceMin);
      maxStartMs = Math.min(maxStartMs, sourceMax - duration);
      if (span.rate !== 1) {
        while (minStartMs <= maxStartMs && editorialTimeForSource(span, minStartMs) < bounds.soleStart) minStartMs += 1;
        while (maxStartMs >= minStartMs && editorialTimeForSource(span, maxStartMs + duration) > bounds.soleEnd) maxStartMs -= 1;
      }
      if (move.startMs < sourceMin || move.startMs >= sourceMax || move.startMs + duration > sourceMax) {
        return {
          ok: false,
          scope: 'audio',
          label: clip.name,
          message: maxStartMs >= minStartMs
            ? `独立移音目标 [${move.startMs}, ${move.startMs + duration}) ms 超出本次出镜裁切／转场独占范围 [${sourceMin}, ${sourceMax}) ms；可行起点范围为 [${minStartMs}, ${maxStartMs}] ms。`
            : `片段时长 ${duration} ms 超出本次出镜独占范围 [${sourceMin}, ${sourceMax}) ms，无法独立移动。`,
        };
      }
      if (span.rate !== 1) {
        const editorialStart = editorialTimeForSource(span, move.startMs);
        const editorialEnd = editorialTimeForSource(span, move.startMs + duration);
        if (editorialStart < bounds.soleStart || editorialEnd > bounds.soleEnd) {
          return {
            ok: false,
            scope: 'occurrence',
            label: clip.name,
            message: maxStartMs >= minStartMs
              ? `变速出镜下目标声音超出独占区间，可行起点范围为 [${minStartMs}, ${maxStartMs}] ms。`
              : `变速出镜下片段时长 ${duration} ms 超出独占区间，无法独立移动。`,
          };
        }
      }
    } catch (error) {
      return {
        ok: false,
        scope: 'occurrence',
        label: clip.name,
        message: error instanceof Error ? error.message : '当前出镜不允许独立移动声音。',
      };
    }
  }
  if (maxStartMs < minStartMs) {
    return { ok: false, scope: 'audio', label: clip.name, message: `片段时长 ${duration} ms 超出可用范围，无法独立移动。` };
  }
  if (move.startMs < minStartMs || move.startMs > maxStartMs) {
    return {
      ok: false,
      scope: 'audio',
      label: clip.name,
      message: `独立移音目标 ${move.startMs} ms 超出可行范围 [${minStartMs}, ${maxStartMs}] ms（片段时长 ${duration} ms）。`,
    };
  }
  if (move.startMs === clip.startMs) {
    return { ok: false, scope: 'audio', label: clip.name, message: `声音已在 ${clip.startMs} ms，未产生变化。` };
  }
  return { ok: true, cue, clip, duration, minStartMs, maxStartMs, span: activeSpan };
}

function buildAdjacentContext(project: Project, shot: Shot, occurrence: StagePickOccurrence | undefined, fromMs: number, toMs: number) {
  let previousShotId: string | undefined;
  let nextShotId: string | undefined;
  const startMs = Math.max(0, Math.min(fromMs, toMs) - 600);
  const endMs = Math.min(shot.durationMs, Math.max(fromMs, toMs) + 600);
  let projectPreviewStartMs = startMs;

  if (occurrence) {
    const spans = editorialClock(editorialView(project, occurrence.sequenceId)).spans;
    const index = spans.findIndex((row) => row.occurrence?.id === occurrence.occurrenceId);
    const span = index >= 0 ? spans[index] : undefined;
    if (index > 0) previousShotId = spans[index - 1]?.shot.id;
    if (index >= 0 && index + 1 < spans.length) nextShotId = spans[index + 1]?.shot.id;
    if (span) {
      const clampedLocal = Math.max(span.sourceInMs, Math.min(Math.max(span.sourceInMs, span.sourceOutMs - 1), startMs));
      projectPreviewStartMs = editorialTimeForSource(span, clampedLocal);
    }
  } else {
    const index = project.shots.findIndex((row) => row.id === shot.id);
    if (index > 0) {
      previousShotId = project.shots[index - 1]?.id;
    }
    if (index >= 0 && index + 1 < project.shots.length) {
      nextShotId = project.shots[index + 1]?.id;
    }
    const shotOffset = project.shots.slice(0, Math.max(0, index)).reduce((sum, row) => sum + row.durationMs, 0);
    projectPreviewStartMs = shotOffset + startMs;
  }

  return {
    ...(previousShotId ? { previousShotId } : {}),
    ...(nextShotId ? { nextShotId } : {}),
    fullProjectPreview: Boolean(occurrence || previousShotId || nextShotId),
    previewWindow: { startMs, endMs },
    projectPreviewStartMs,
  };
}

function buildPreservedItems(
  project: Project,
  shot: Shot,
  cue: EffectCue | undefined,
  targetLayerId: string | undefined,
  occurrence: StagePickOccurrence | undefined,
  audioPolicy?: EffectRetimeAudioPolicy,
  movedClipId?: string,
): ReviewReworkItem[] {
  const items: ReviewReworkItem[] = [];
  const cueAudio = new Set(cue?.audioClipIds ?? []);
  const lockedAudio = new Set(cue?.lockedAudioClipIds ?? []);
  const policyByClip = new Map(audioPolicy?.map((row) => [row.clipId, row.mode]));
  for (const clip of shot.audioClips) {
    if (clip.id === movedClipId) continue;
    const policyMode = policyByClip.get(clip.id);
    if (policyMode === 'lock' || policyMode === 'detach') {
      items.push({
        kind: 'locked-audio',
        id: clip.id,
        label: clip.name,
        atMs: clip.startMs,
        reason: policyMode === 'lock' ? '按本次选择固定声音时间' : '已断开联动，留在原位',
      });
    } else if (lockedAudio.has(clip.id) && policyMode !== 'follow') {
      items.push({ kind: 'locked-audio', id: clip.id, label: clip.name, atMs: clip.startMs, reason: '已锁定声音时间' });
    } else if (!cueAudio.has(clip.id) || movedClipId !== undefined) {
      items.push({
        kind: clip.role === 'bgm' ? 'music' : 'audio',
        id: clip.id,
        label: clip.name,
        atMs: clip.startMs,
        reason: clip.role === 'bgm' ? '音乐轨保持不动' : '非本次落地声，保持不动',
      });
    }
  }
  const otherShots = occurrence
    ? editorialClock(editorialView(project, occurrence.sequenceId)).spans
        .filter((span) => span.occurrence?.id !== occurrence.occurrenceId)
        .map((span) => ({ id: span.shot.id, label: `${span.shot.name}（第 ${span.index + 1} 段）` }))
    : project.shots
        .filter((row) => row.id !== shot.id)
        .map((row) => ({ id: row.id, label: row.name }));
  for (const other of otherShots.slice(0, 12)) {
    items.push({ kind: 'adjacent-shot', id: other.id, label: other.label, reason: '其他镜头／出场保持不变' });
  }
  if (targetLayerId) {
    const layer = shot.layers.find((row) => row.id === targetLayerId);
    if (layer) {
      items.push({
        kind: 'manual-position',
        id: layer.id,
        label: layer.name,
        reason: '保留已手调的空间落点坐标与姿态数值',
      });
    }
  }
  return items;
}

function checkWorldLandingPreserved(
  beforeProject: Project,
  beforeShot: Shot,
  beforeTimeMs: number,
  afterProject: Project,
  afterShot: Shot,
  afterTimeMs: number,
  targetLayerId: string | undefined,
): boolean {
  if (!targetLayerId) return true;
  const clampedBefore = Math.min(beforeShot.durationMs, Math.max(0, beforeTimeMs));
  const clampedAfter = Math.min(afterShot.durationMs, Math.max(0, afterTimeMs));
  const beforePose = evaluateShotAtTime(beforeShot, clampedBefore, beforeProject).layers.find(
    (row) => row.id === targetLayerId,
  );
  const afterPose = evaluateShotAtTime(afterShot, clampedAfter, afterProject).layers.find(
    (row) => row.id === targetLayerId,
  );
  if (!beforePose || !afterPose) return false;
  const beforeWorld = evaluatedLayerWorldMatrix(beforePose);
  const afterWorld = evaluatedLayerWorldMatrix(afterPose);
  return (
    Math.abs(beforeWorld.tx - afterWorld.tx) <= 1e-3 &&
    Math.abs(beforeWorld.ty - afterWorld.ty) <= 1e-3 &&
    Math.abs(beforePose.scaleX - afterPose.scaleX) <= 1e-4 &&
    Math.abs(beforePose.scaleY - afterPose.scaleY) <= 1e-4 &&
    Math.abs(beforePose.rotationDeg - afterPose.rotationDeg) <= 1e-4
  );
}

function manualLandingConflict(layerId: string | undefined, layerName: string | undefined): ReviewReworkConflict {
  return {
    scope: 'layer',
    targetId: layerId,
    label: layerName ?? '目标图层',
    actionLabel: '核对手调落点',
    message: '改时后世界坐标落点发生偏移，请核对父级动画或插值曲线。',
    independentAllowed: false,
  };
}

function applyOccurrenceAudioMove(
  project: Project,
  sourceShot: Shot,
  occurrence: StagePickOccurrence,
  clipId: string,
  startMs: number,
): { readonly project: Project; readonly takeId: string } {
  const sequence = project.editorialSequences?.find((row) => row.id === occurrence.sequenceId);
  if (!sequence) throw new Error('找不到指定的剪辑序列。');
  const existingSet = project.shotTakes?.find((row) => row.shotId === sourceShot.id);
  const baseShot = editorialClock(editorialView(project, occurrence.sequenceId)).spans
    .find((span) => span.occurrence?.id === occurrence.occurrenceId)?.shot;
  if (!baseShot) throw new Error('找不到指定出镜。');
  const working = {
    ...project,
    shots: project.shots.map((row) => (row.id === sourceShot.id ? baseShot : row)),
  };
  const moved = new AudioClipService().move(working, { shotId: sourceShot.id, clipId, startMs });
  const alternate = moved.shots.find((row) => row.id === sourceShot.id)!;
  const set = existingSet ?? { shotId: sourceShot.id, activeId: crypto.randomUUID(), takes: [] };
  const takes = set.takes.length ? set.takes : [{ id: set.activeId, name: '原版', overrides: [] }];
  const takeId = crypto.randomUUID();
  const baseLabel = `仅移声音 · 第 ${occurrence.index} 段`;
  let name = baseLabel;
  for (let i = 2; takes.some((row) => row.name === name); i += 1) name = `${baseLabel} ${i}`;
  const withTake: Project = {
    ...project,
    shotTakes: [
      ...(project.shotTakes ?? []).filter((row) => row.shotId !== sourceShot.id),
      { ...set, takes: [...takes, { id: takeId, name, overrides: shotTakeOverrides(sourceShot, alternate) }] },
    ],
  };
  const updated = saveEditorialSequence(withTake, {
    ...sequence,
    occurrences: sequence.occurrences.map((row) =>
      row.id === occurrence.occurrenceId ? { ...row, takeId } : row,
    ),
  });
  return { project: updated, takeId };
}

function collectIndependentOptions(
  project: Project,
  sourceShot: Shot,
  resolvedShot: Shot,
  mark: ReviewMark,
  fps: number,
  cue: EffectCue,
  targetTimeMs: number,
  deltaMs: number,
  occurrence: StagePickOccurrence | undefined,
  deltaFrames: number,
  includePolicyOptions = true,
): ReviewReworkIndependentOption[] {
  const options: ReviewReworkIndependentOption[] = [];
  const audioService = new AudioClipService();
  let occurrenceBounds: ReturnType<typeof resolveOccurrenceExclusiveBounds> | undefined;
  let occurrenceBoundsBlocked = false;
  if (occurrence) {
    try {
      occurrenceBounds = resolveOccurrenceExclusiveBounds(project, occurrence.sequenceId, occurrence.occurrenceId);
    } catch {
      occurrenceBoundsBlocked = true;
    }
  }

  for (const clipId of cue.audioClipIds) {
    const clip = resolvedShot.audioClips.find((row) => row.id === clipId);
    if (!clip || clip.role === 'dialogue' || clip.role === 'bgm') continue;
    if (includePolicyOptions) {
      for (const mode of ['lock', 'detach'] as const) {
        const policy: EffectRetimeAudioPolicy = [{ clipId, mode }];
        let viable = false;
        if (occurrence) {
          try {
            planEditorialCueRetime(project, {
              sequenceId: occurrence.sequenceId,
              occurrenceId: occurrence.occurrenceId,
              cueId: cue.id,
              deltaFrames,
              audioPolicy: policy,
            });
            viable = true;
          } catch {
            // Independent option is unavailable when editorial cue retime rejects it.
          }
        } else {
          const trial = planEffectCueRetime(project, sourceShot.id, cue.id, targetTimeMs, policy);
          viable = trial.receipt.conflicts.length === 0 && trial.receipt.changed;
        }
        if (viable) {
          options.push({
            id: `${mode}:${clipId}`,
            label: mode === 'lock' ? `保留「${clip.name}」原时点并移动动作` : `断开「${clip.name}」并只移动动作`,
            description: mode === 'lock' ? '动作改时，此声音留在原位且保留关联。' : '动作改时，此声音留在原位并解除本次联动。',
            audioPolicy: policy,
          });
        }
      }
    }
    if (occurrenceBoundsBlocked) continue;
    let candidateStartMs = clip.startMs + deltaMs;
    if (occurrenceBounds && occurrenceBounds.span.rate !== 1) {
      const sample = (frame: number) => exportFrameTimeMs(frame, fps);
      const fromFrame = editingFrameForSource(occurrenceBounds.span, clip.startMs, fps);
      const toFrame = fromFrame + deltaFrames;
      const targetEditorial = sample(toFrame);
      if (toFrame < 0 || targetEditorial < occurrenceBounds.soleStart || targetEditorial >= occurrenceBounds.soleEnd) {
        continue;
      }
      candidateStartMs = editorialSourceTime(occurrenceBounds.span, targetEditorial);
    }
    const validation = validateStandaloneAudioMove(
      project,
      resolvedShot,
      mark,
      fps,
      occurrence,
      { clipId, startMs: candidateStartMs },
      cue.id,
    );
    if (!validation.ok) continue;
    try {
      const trialProject = occurrence
        ? applyOccurrenceAudioMove(project, sourceShot, occurrence, clipId, candidateStartMs).project
        : audioService.move(project, { shotId: sourceShot.id, clipId, startMs: candidateStartMs });
      const trialShot = occurrence
        ? editorialClock(editorialView(trialProject, occurrence.sequenceId))
            .spans.find((span) => span.occurrence?.id === occurrence.occurrenceId)?.shot
        : trialProject.shots.find((row) => row.id === sourceShot.id);
      const trialClip = trialShot?.audioClips.find((row) => row.id === clipId);
      if (!trialClip || trialClip.startMs !== candidateStartMs) continue;
      options.push({
        id: `audio-only:${clipId}`,
        label: `仅独立移动声音「${clip.name}」`,
        description: `单独移到 ${candidateStartMs} ms，动作保持原位。`,
        standaloneAudioMove: { clipId, startMs: candidateStartMs },
      });
    } catch {
      // Sound cannot move independently either.
    }
  }
  return options;
}

/** Turn an annotated occluded target + timing directive into a read-only rework plan with explicit impact & conflict isolation. */
export function planReviewDelayRework(project: Project, input: ReviewReworkInput): ReviewReworkPlan {
  const fps = project.fps;
  const sourceShot = project.shots.find((row) => row.id === input.shotId);
  const baseBlocked = (
    message: string,
    scope: ReviewReworkConflict['scope'],
    actionLabel: string,
    label: string,
    extra?: Partial<ReviewReworkPlan>,
  ): ReviewReworkPlan => ({
    status: 'blocked',
    shotId: input.shotId,
    markId: input.markId,
    fps,
    deltaFrames: input.deltaFrames ?? 0,
    deltaMs: 0,
    manualLandingPreserved: true,
    moving: [],
    preserved: [],
    conflicts: [{ scope, label, actionLabel, message, independentAllowed: false }],
    independentOptions: [],
    adjacentContext: {
      fullProjectPreview: false,
      previewWindow: { startMs: 0, endMs: sourceShot?.durationMs ?? 0 },
      projectPreviewStartMs: 0,
    },
    project,
    ...extra,
  });

  if (!sourceShot) {
    return baseBlocked('找不到批注所属镜头。', 'mark', '定位镜头', '镜头');
  }
  const mark = sourceShot.reviewMarks?.find((row) => row.id === input.markId);
  if (!mark) {
    return baseBlocked('找不到指定的导演批注。', 'mark', '定位批注', '批注');
  }
  if (
    (input.location?.sequenceId && mark.occurrence && input.location.sequenceId !== mark.occurrence.sequenceId) ||
    (input.location?.occurrenceId && mark.occurrence && input.location.occurrenceId !== mark.occurrence.occurrenceId)
  ) {
    return baseBlocked('批注指向的是另一处出场，请切回对应出场再试演。', 'occurrence', '核对出场', '出场身份');
  }
  const location = mark.occurrence ?? input.location;

  let resolvedShot: Shot;
  let occurrence: StagePickOccurrence | undefined;
  try {
    const resolved = resolveStagePickOccurrence(project, sourceShot.id, location);
    resolvedShot = resolved.shot;
    occurrence = resolved.occurrence;
    if (mark.occurrence?.takeId && occurrence?.takeId !== mark.occurrence.takeId) {
      return baseBlocked('批注记录的演法版本已变化，请重新核对后再试演。', 'occurrence', '核对演法', '演法版本');
    }
  } catch (error) {
    return baseBlocked(error instanceof Error ? error.message : '无法定位批注对应的出场。', 'occurrence', '定位出场', '出场身份');
  }

  const layerId = mark.target?.layerId;
  const targetLayer = layerId ? resolvedShot.layers.find((row) => row.id === layerId) : undefined;
  if (layerId && !targetLayer) {
    return baseBlocked('批注绑定的图层已不在这次出场中。', 'layer', '定位目标图层', mark.target?.name ?? '目标图层', {
      layerId,
      layerName: mark.target?.name,
      occurrence,
    });
  }

  // Dedicated domain path for standalone independent sound move (never mutates the source shot for an occurrence!).
  if (input.standaloneAudioMove) {
    const { clipId, startMs } = input.standaloneAudioMove;
    const validation = validateStandaloneAudioMove(
      project, resolvedShot, mark, fps, occurrence, input.standaloneAudioMove, input.cueId,
    );
    if (!validation.ok) {
      return baseBlocked(validation.message, validation.scope, '移动独立声音', validation.label, {
        layerId,
        layerName: targetLayer?.name ?? mark.target?.name,
        occurrence,
      });
    }
    const { cue, clip } = validation;
    const { deltaMs, deltaFrames } = audioDelay(clip.startMs, startMs, fps, validation.span);
    const adjacentContext = buildAdjacentContext(project, resolvedShot, occurrence, clip.startMs, startMs);
    const preserved = buildPreservedItems(project, resolvedShot, cue, layerId, occurrence, undefined, clipId);
    try {
      const moved = occurrence
        ? applyOccurrenceAudioMove(project, sourceShot, occurrence, clipId, startMs)
        : { project: new AudioClipService().move(project, { shotId: sourceShot.id, clipId, startMs }), takeId: undefined };
      const updatedShot = occurrence
        ? editorialClock(editorialView(moved.project, occurrence.sequenceId))
            .spans.find((span) => span.occurrence?.id === occurrence!.occurrenceId)?.shot
        : moved.project.shots.find((row) => row.id === sourceShot.id);
      if (!updatedShot) {
        throw new Error('改后找不到指定镜头或出镜，无法核对落点。');
      }
      const movedClip = updatedShot.audioClips.find((row) => row.id === clipId);
      if (!movedClip || movedClip.startMs !== startMs) {
        return baseBlocked(
          `实际声音落点 ${movedClip?.startMs ?? '未知'} ms 与请求 ${startMs} ms 不一致；可行起点范围为 [${validation.minStartMs}, ${validation.maxStartMs}] ms。`,
          'audio',
          '移动独立声音',
          clip.name,
          {
            layerId,
            layerName: targetLayer?.name ?? mark.target?.name,
            occurrence,
            cueId: cue.id,
            preserved,
            adjacentContext,
          },
        );
      }
      const manualLandingPreserved = checkWorldLandingPreserved(
        project, resolvedShot, mark.timeMs, moved.project, updatedShot, mark.timeMs, layerId,
      );
      return {
        status: manualLandingPreserved ? 'ready' : 'blocked',
        shotId: sourceShot.id,
        markId: mark.id,
        layerId,
        layerName: targetLayer?.name ?? mark.target?.name,
        occurrence,
        cueId: cue.id,
        fps,
        deltaFrames,
        deltaMs,
        fromMs: clip.startMs,
        toMs: movedClip.startMs,
        ...(moved.takeId ? { takeId: moved.takeId } : {}),
        manualLandingPreserved,
        moving: [{ kind: 'audio', id: clip.id, label: clip.name, beforeMs: clip.startMs, afterMs: movedClip.startMs }],
        preserved,
        conflicts: manualLandingPreserved ? [] : [manualLandingConflict(layerId, targetLayer?.name)],
        independentOptions: [],
        adjacentContext,
        suggestedCommand: {
          name: 'audio.edit',
          shotId: sourceShot.id,
          clipId,
          startMs: movedClip.startMs,
          ...(occurrence ? { sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId } : {}),
        },
        project: moved.project,
      };
    } catch (error) {
      return baseBlocked(error instanceof Error ? error.message : '无法独立移动声音。', 'audio', '移动独立声音', clip.name, {
        layerId,
        layerName: targetLayer?.name ?? mark.target?.name,
        occurrence,
        cueId: cue.id,
        deltaFrames,
        deltaMs,
        fromMs: clip.startMs,
        toMs: startMs,
        preserved,
        adjacentContext,
      });
    }
  }

  const deltaFrames = input.deltaFrames ?? parseReworkDelayFrames(input.textOverride ?? mark.text ?? '');
  if (deltaFrames === null || !Number.isSafeInteger(deltaFrames) || deltaFrames === 0) {
    return baseBlocked('未能从批注识别明确的提前或延后帧数（例如“晚三帧”）。', 'mark', '解析改时意见', '返工意见', {
      layerId,
      layerName: targetLayer?.name ?? mark.target?.name,
      occurrence,
    });
  }

  const cueMatch = matchCueForMark(resolvedShot, mark, fps, input.cueId);
  if (!cueMatch.cue) {
    return baseBlocked(cueMatch.error ?? '找不到可改时的声画关联。', 'cue', '匹配声画接点', mark.target?.name ?? '接点', {
      layerId,
      layerName: targetLayer?.name ?? mark.target?.name,
      occurrence,
      preserved: buildPreservedItems(project, resolvedShot, undefined, layerId, occurrence, input.audioPolicy),
    });
  }
  const cue = cueMatch.cue;
  const fromMs = effectDriverTime(resolvedShot, cue.driver);
  if (fromMs === undefined) {
    return baseBlocked('接点的驱动事件或标记已失效。', 'cue', '核对接点起点', cue.name, {
      layerId,
      layerName: targetLayer?.name ?? mark.target?.name,
      occurrence,
      cueId: cue.id,
    });
  }
  const baseFrame = frameIndexForTimeMs(fromMs, fps);
  const onGrid = fromMs === frameTimeMs(baseFrame, fps);
  const targetFrame = baseFrame + deltaFrames;
  const rawToMs = onGrid
    ? (targetFrame >= 0 ? frameTimeMs(targetFrame, fps) : Math.round((targetFrame * 1_000) / fps))
    : fromMs + frameTimeMs(Math.abs(deltaFrames), fps) * Math.sign(deltaFrames);
  const toMs = rawToMs;
  const deltaMs = toMs - fromMs;
  const preserved = buildPreservedItems(project, resolvedShot, cue, layerId, occurrence, input.audioPolicy);
  const adjacentContext = buildAdjacentContext(
    project, resolvedShot, occurrence, fromMs, Math.max(0, Math.min(resolvedShot.durationMs, toMs)),
  );

  const common = {
    shotId: sourceShot.id,
    markId: mark.id,
    layerId,
    layerName: targetLayer?.name ?? mark.target?.name,
    occurrence,
    cueId: cue.id,
    fps,
    deltaFrames,
    deltaMs,
    fromMs,
    toMs,
    adjacentContext,
    preserved,
  };

  if (occurrence) {
    try {
      const editorial = planEditorialCueRetime(project, {
        sequenceId: occurrence.sequenceId,
        occurrenceId: occurrence.occurrenceId,
        cueId: cue.id,
        deltaFrames,
        audioPolicy: input.audioPolicy,
      });
      const updatedShot = editorialClock(editorialView(editorial.project, occurrence.sequenceId))
        .spans.find((span) => span.occurrence?.id === occurrence.occurrenceId)?.shot;
      if (!updatedShot) {
        throw new Error('改后找不到指定出镜，无法核对落点。');
      }
      const manualLandingPreserved = checkWorldLandingPreserved(
        project, resolvedShot, editorial.receipt.fromMs, editorial.project, updatedShot, editorial.receipt.toMs, layerId,
      );
      const moving: ReviewReworkItem[] = editorial.receipt.following.map((row) => ({
        kind: row.kind,
        ...(row.id ? { id: row.id } : {}),
        label: row.label,
        beforeMs: row.beforeMs,
        afterMs: row.afterMs,
      }));
      const driftOptions = manualLandingPreserved
        ? []
        : collectIndependentOptions(
            project, sourceShot, resolvedShot, mark, fps, cue, editorial.receipt.toMs,
            editorial.receipt.toMs - editorial.receipt.fromMs, occurrence, deltaFrames, false,
          );
      return {
        ...common,
        fromMs: editorial.receipt.fromMs,
        toMs: editorial.receipt.toMs,
        deltaMs: exportFrameTimeMs(editorial.receipt.toFrame, fps) - exportFrameTimeMs(editorial.receipt.fromFrame, fps),
        takeId: editorial.takeId,
        status: manualLandingPreserved ? 'ready' : 'blocked',
        manualLandingPreserved,
        moving,
        conflicts: manualLandingPreserved ? [] : [{
          ...manualLandingConflict(layerId, targetLayer?.name),
          independentAllowed: driftOptions.length > 0,
        }],
        independentOptions: driftOptions,
        suggestedCommand: {
          name: 'editorial.cue-retime',
          sequenceId: occurrence.sequenceId,
          occurrenceId: occurrence.occurrenceId,
          cueId: cue.id,
          deltaFrames,
          ...(input.audioPolicy ? { audioPolicy: input.audioPolicy } : {}),
        },
        project: editorial.project,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法在当前出镜改时。';
      const independentOptions = collectIndependentOptions(
        project, sourceShot, resolvedShot, mark, fps, cue, toMs, deltaMs, occurrence, deltaFrames,
      );
      return {
        ...common,
        status: independentOptions.length > 0 ? 'partial-conflict' : 'blocked',
        manualLandingPreserved: true,
        moving: [],
        conflicts: [{
          scope: 'occurrence',
          targetId: cue.id,
          label: cue.name,
          actionLabel: `出镜改时（${deltaFrames > 0 ? '+' : ''}${deltaFrames} 帧）`,
          message,
          independentAllowed: independentOptions.length > 0,
        }],
        independentOptions,
        project,
      };
    }
  }

  if (rawToMs < 0 || rawToMs > resolvedShot.durationMs) {
    // Off-grid cues move by rounded frame durations relative to their original time.
    const earlyMs = lastValidFrameTime(fromMs, fps);
    const maxEarlyFrames = frameIndexForTimeMs(earlyMs, fps);
    const originMs = onGrid ? 0 : fromMs;
    const lateMs = lastValidFrameTime(resolvedShot.durationMs - originMs, fps);
    const maxLateFrames = frameIndexForTimeMs(lateMs, fps) - (onGrid ? baseFrame : 0);
    const hint = rawToMs < 0
      ? `最多可提前 ${maxEarlyFrames} 帧至 ${fromMs - earlyMs} ms`
      : `最多可延后 ${maxLateFrames} 帧至 ${originMs + lateMs} ms`;
    return baseBlocked(
      `目标时间 ${rawToMs} ms 超出镜头范围 [0, ${resolvedShot.durationMs}] ms；${hint}。`,
      'cue',
      '核对改时范围',
      cue.name,
      {
        layerId,
        layerName: targetLayer?.name ?? mark.target?.name,
        cueId: cue.id,
        fromMs,
        preserved,
        adjacentContext,
      },
    );
  }

  const planned = planEffectCueRetime(project, sourceShot.id, cue.id, toMs, input.audioPolicy);
  if (planned.receipt.conflicts.length > 0) {
    const independentOptions = collectIndependentOptions(
      project, sourceShot, resolvedShot, mark, fps, cue, toMs, deltaMs, undefined, deltaFrames,
    );
    const conflicts: ReviewReworkConflict[] = planned.receipt.conflicts.map((message) => ({
      scope: 'cue',
      targetId: cue.id,
      label: cue.name,
      actionLabel: `节拍改时（${fromMs} → ${toMs} ms）`,
      message,
      independentAllowed: independentOptions.length > 0,
    }));
    return {
      ...common,
      status: independentOptions.length > 0 ? 'partial-conflict' : 'blocked',
      manualLandingPreserved: true,
      moving: [],
      conflicts,
      independentOptions,
      project,
    };
  }
  if (!planned.receipt.changed || planned.receipt.toMs !== toMs) {
    return baseBlocked(
      planned.receipt.changed
        ? `实际目标时间 ${planned.receipt.toMs} ms 与请求 ${toMs} ms 不一致，未写入工程。`
        : '本次改时未产生任何变化，未新建演法或撤销记录。',
      'cue',
      '核对改时结果',
      cue.name,
      {
        layerId,
        layerName: targetLayer?.name ?? mark.target?.name,
        cueId: cue.id,
        fromMs: planned.receipt.fromMs,
        toMs: planned.receipt.toMs,
        preserved,
        adjacentContext,
      },
    );
  }

  const actualFromMs = planned.receipt.fromMs;
  const actualToMs = planned.receipt.toMs;
  const actualDeltaMs = actualToMs - actualFromMs;
  const actualDeltaFrames = frameIndexForTimeMs(actualToMs, fps) - frameIndexForTimeMs(actualFromMs, fps);
  const updatedShot = planned.project.shots.find((row) => row.id === sourceShot.id)!;
  const manualLandingPreserved = checkWorldLandingPreserved(
    project, resolvedShot, actualFromMs, planned.project, updatedShot, actualToMs, layerId,
  );
  const moving: ReviewReworkItem[] = planned.receipt.following.map((row) => ({
    kind: row.kind,
    ...(row.id ? { id: row.id } : {}),
    label: row.label,
    beforeMs: row.beforeMs,
    afterMs: row.afterMs,
  }));
  const driftOptions = manualLandingPreserved
    ? []
    : collectIndependentOptions(
        project, sourceShot, resolvedShot, mark, fps, cue, actualToMs, actualDeltaMs, undefined, actualDeltaFrames, false,
      );

  return {
    ...common,
    fromMs: actualFromMs,
    toMs: actualToMs,
    deltaMs: actualDeltaMs,
    deltaFrames: actualDeltaFrames,
    status: manualLandingPreserved ? 'ready' : 'blocked',
    manualLandingPreserved,
    moving,
    conflicts: manualLandingPreserved ? [] : [{
      ...manualLandingConflict(layerId, targetLayer?.name),
      independentAllowed: driftOptions.length > 0,
    }],
    independentOptions: driftOptions,
    suggestedCommand: {
      name: 'effects.retime',
      shotId: sourceShot.id,
      cueId: cue.id,
      targetTimeMs: actualToMs,
      ...(input.audioPolicy ? { audioPolicy: input.audioPolicy } : {}),
    },
    project: planned.project,
  };
}
