import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import type { Dialogue, Project, Shot } from '../models';
import { assertShotEditable } from '../models/shotFinal';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import {
  assertUnchangedVoiceParticleDependencies,
  describeScriptLineVoiceTarget,
  scriptLineVoiceTimingImpact,
} from '../scene/scriptLineVoiceRevision';
import { resolveTimelineFrameTime } from '../timeline/frame-grid';
import { editDialogueAnchor } from './DialogueAnchorService';
import { DialogueService, type RecordingSteps } from './DialogueService';
import {
  exclusiveOccurrenceTake,
  occurrenceTakeSource,
  writeOccurrenceTake,
} from './EditorialOccurrenceTake';
import { upsertExpressionEventAtTime } from './ExpressionEventService';
import { MOUTH_POSE_FRAME_MS } from './MouthPoseRuleService';
import { planAutoSpeedupForLine } from './incrementalVoicePolicy';
import { ShotService } from './ShotService';

export type RetakeTarget =
  | { readonly kind: 'occurrence'; readonly sequenceId: string; readonly occurrenceId: string; readonly takeId: string | null }
  | { readonly kind: 'shared' };

export interface RetakeListenerCue {
  readonly layerId: string;
  readonly expressionId: string;
  readonly beforeEndMs: number;
  readonly holdMs: number;
}

export interface RetakeLineInput {
  readonly shotId: string;
  readonly dialogueId: string;
  readonly expectedText: string;
  readonly expectedAssetId: string;
  readonly text: string;
  readonly assetId: string;
  readonly allowExtend?: boolean;
  readonly pausePolicy?: 'borrow' | 'tighten';
  readonly target?: RetakeTarget;
  readonly headPartIds?: readonly string[];
  readonly listener?: RetakeListenerCue;
}

export interface RetakeBatchInput {
  readonly mode?: 'plan' | 'apply';
  readonly lines: readonly RetakeLineInput[];
  /** Explicit user-selected valid subset to adopt without touching unselected lines. */
  readonly selectedDialogueIds?: readonly string[];
  /** Manual mouth event IDs explicitly confirmed by the director after 1x comparison. */
  readonly confirmManualMouthCollisions?: readonly { dialogueId: string; eventId: string }[];
}

export type RetakeBatchConflictKind =
  | 'corrupt-or-missing-audio'
  | 'locked-shot'
  | 'locked-speaker'
  | 'manual-mouth-collision'
  | 'subtitle-collision'
  | 'stale-source'
  | 'timing-conflict'
  | 'unsupported-audio-state'
  | 'scope-conflict'
  | 'duplicate-dialogue'
  | 'missing-dialogue'
  | 'performance-conflict';

export interface RetakeManualMouthCollision {
  readonly eventId: string;
  readonly eventKind: 'mouth-pose' | 'mouth-cue';
  readonly shotId: string;
  readonly dialogueId: string;
  readonly layerId: string;
  readonly manualWindow: { readonly startMs: number; readonly endMs: number };
  readonly stressWindow: { readonly startMs: number; readonly endMs: number };
  readonly comparisonWindow: { readonly startMs: number; readonly endMs: number };
  readonly reason: string;
}

export interface RetakeBatchConflict {
  readonly kind: RetakeBatchConflictKind;
  readonly severity: 'blocker' | 'comparison-required';
  readonly shotId: string;
  readonly dialogueId: string;
  readonly assetId: string;
  readonly message: string;
  readonly eventId?: string;
  readonly collision?: RetakeManualMouthCollision;
}

export interface RetakeBatchLineReport {
  readonly shotId: string;
  readonly dialogueId: string;
  readonly assetId: string;
  readonly status: 'valid' | 'reused' | 'conflict';
  readonly auditionable: boolean;
  readonly preservedIndependentSubtitle: boolean;
  readonly preservedManualMouthEventIds: readonly string[];
  readonly timing?: RehearsedTiming;
  readonly mouthCollisions: readonly RetakeManualMouthCollision[];
  readonly conflicts: readonly RetakeBatchConflict[];
}

export interface RetakeLineReceipt {
  readonly shotId: string;
  readonly dialogueId: string;
  readonly assetId: string;
  readonly status?: string;
  readonly previousAssetId?: string;
  readonly durationMs?: number;
  readonly extension?: number;
  readonly timing?: RehearsedTiming;
  readonly tailMs?: number;
  readonly thought?: boolean;
  readonly speakerLayerId?: string | null;
  readonly headPartIds?: readonly string[];
  readonly listener?: RetakeListenerCue;
  readonly changes?: ReturnType<typeof scriptLineVoiceTimingImpact>;
  readonly target?: RetakeTarget;
  readonly editorialPositionMs?: { readonly startMs: number; readonly endMs: number };
  readonly preservedIndependentSubtitle?: boolean;
  readonly preservedManualMouthEventIds?: readonly string[];
}

export interface RetakeBatchResult {
  readonly project: Project;
  readonly receipt: {
    readonly lines: RetakeLineReceipt[];
    readonly shifted: { readonly shotId: string; readonly offsetMs: number }[];
    readonly durationDeltaMs: number;
  };
}

export interface RetakeBatchPlan {
  readonly canApplyWholeBatch: boolean;
  readonly conflicts: readonly RetakeBatchConflict[];
  readonly lineReports: readonly RetakeBatchLineReport[];
  readonly auditionableDialogueIds: readonly string[];
  /** Read-only in-memory preview containing ONLY the valid/auditionable lines (never committed automatically). */
  readonly auditionCandidateProject: Project | null;
  /** Read-only in-memory preview for comparing colliding manual-mouth lines at 1x speed. */
  readonly comparisonCandidateProject: Project | null;
  /** Present only when `canApplyWholeBatch` is true. */
  readonly wholeBatchResult: RetakeBatchResult | null;
}

export class RetakeBatchConflictError extends Error {
  constructor(
    message: string,
    readonly conflicts: readonly RetakeBatchConflict[],
    readonly auditionableDialogueIds: readonly string[],
    readonly lineReports: readonly RetakeBatchLineReport[],
  ) {
    super(message);
    this.name = 'RetakeBatchConflictError';
  }
}

const COMPARISON_CONTEXT_PAD_MS = 200;

export function manualClosedMouthWindows(project: Project, shot: Shot, line: Dialogue, clipStartMs: number, clipEndMs: number) {
  const speaker = resolveDialogueSpeakerLayer(shot, line);
  if (!speaker || speaker.source.kind !== 'character') return [];
  const { characterId } = speaker.source;
  const character = project.characters.find(c => c.id === characterId);
  const poseSet = character?.mouthPoseSet;
  const closedPoseIds = new Set<string>(
    poseSet
      ? [poseSet.restPoseId, poseSet.analyzerMapping.rest, poseSet.analyzerMapping.closed].filter(Boolean)
      : [],
  );

  const windows: { eventId: string; eventKind: 'mouth-pose' | 'mouth-cue'; startMs: number; endMs: number }[] = [];
  const checkWindow = (eventId: string, eventKind: 'mouth-pose' | 'mouth-cue', startMs: number, endMs: number) => {
    if (startMs < clipEndMs && endMs > clipStartMs) windows.push({ eventId, eventKind, startMs, endMs });
  };
  for (const event of shot.timelineEvents) {
    if (event.layerId !== speaker.id) continue;
    if (event.type === 'mouth-pose' && event.origin === 'manual') {
      if (closedPoseIds.has(event.poseId)) {
        checkWindow(event.id, 'mouth-pose', event.startMs, event.endMs);
      }
    }
  }

  const mouthCues = shot.timelineEvents
    .filter((event) => event.type === 'mouth-cue' && event.layerId === speaker.id)
    .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  for (let i = 0; i < mouthCues.length; i++) {
    const cue = mouthCues[i]!;
    if (cue.type !== 'mouth-cue' || cue.state !== 'rest') continue;
    const nextCue = mouthCues[i + 1];
    const cueEnd = nextCue ? Math.min(clipEndMs, nextCue.startMs) : clipEndMs;
    if (cue.startMs < clipEndMs && cueEnd > clipStartMs) {
      checkWindow(cue.id, 'mouth-cue', cue.startMs, cueEnd);
    }
  }

  return windows;
}

/**
 * Detect ONLY real collisions between a new recording's stress/strong opening
 * and authored manual closed/rest mouth poses or cues on the speaker layer.
 * Non-colliding manual mouth cues/poses are preserved untouched.
 */
export function detectManualMouthCollisions(
  project: Project,
  shot: Shot,
  line: Dialogue,
  clipStartMs: number,
  clipEndMs: number,
  newSteps?: RecordingSteps,
  playbackRate = 1,
): RetakeManualMouthCollision[] {
  if (!newSteps || newSteps.kind !== 'recording') return [];
  const speaker = resolveDialogueSpeakerLayer(shot, line);
  if (!speaker) return [];
  const collisions: RetakeManualMouthCollision[] = [];
  const checkWindow = (
    eventId: string,
    eventKind: 'mouth-pose' | 'mouth-cue',
    winStartMs: number,
    winEndMs: number,
  ) => {
    const overlapStart = Math.max(winStartMs, clipStartMs);
    const overlapEnd = Math.min(winEndMs, clipEndMs);
    if (overlapEnd <= overlapStart) return;
    const frameMs = MOUTH_POSE_FRAME_MS / playbackRate;
    const firstFrame = Math.floor((overlapStart - clipStartMs) / frameMs);
    const lastFrame = Math.ceil((overlapEnd - clipStartMs) / frameMs);
    let stressStart: number | null = null;
    let stressEnd = 0;
    for (let f = Math.max(0, firstFrame); f < Math.min(newSteps.steps.length, lastFrame); f++) {
      if (newSteps.steps[f] === '2') {
        const frameStart = clipStartMs + Math.ceil(f * frameMs);
        const frameEnd = Math.min(overlapEnd, clipStartMs + Math.ceil((f + 1) * frameMs));
        if (stressStart === null) stressStart = Math.max(overlapStart, frameStart);
        stressEnd = Math.max(stressEnd, frameEnd);
      }
    }
    if (stressStart === null || stressEnd <= stressStart) return;
    collisions.push({
      eventId,
      eventKind,
      shotId: shot.id,
      dialogueId: line.id,
      layerId: speaker.id,
      manualWindow: { startMs: overlapStart, endMs: overlapEnd },
      stressWindow: { startMs: stressStart, endMs: stressEnd },
      comparisonWindow: {
        startMs: Math.max(clipStartMs, overlapStart - COMPARISON_CONTEXT_PAD_MS),
        endMs: Math.min(clipEndMs, overlapEnd + COMPARISON_CONTEXT_PAD_MS),
      },
      reason: `新录音重音（${stressStart}–${stressEnd}ms）撞上手调闭嘴（${overlapStart}–${overlapEnd}ms），请原速比较该片段后决定。`,
    });
  };

  for (const win of manualClosedMouthWindows(project, shot, line, clipStartMs, clipEndMs)) {
    checkWindow(win.eventId, win.eventKind, win.startMs, win.endMs);
  }
  return collisions;
}

function collectManualMouthEventIds(shot: Shot, line: Dialogue, clipStartMs: number, clipEndMs: number): string[] {
  const speaker = resolveDialogueSpeakerLayer(shot, line);
  if (!speaker) return [];
  const ids: string[] = [];
  for (const event of shot.timelineEvents) {
    if (event.layerId !== speaker.id) continue;
    if (event.type === 'mouth-pose' && event.origin === 'manual') {
      if (event.dialogueId === line.id || (event.startMs < clipEndMs && event.endMs > clipStartMs)) {
        ids.push(event.id);
      }
    } else if (event.type === 'mouth-cue' && event.startMs >= clipStartMs && event.startMs < clipEndMs) {
      ids.push(event.id);
    }
  }
  return ids;
}

function hasIndependentSubtitle(line: Dialogue, clip: { startMs: number; endMs: number }): boolean {
  return Boolean(
    line.subtitleWindow ||
    line.audioDurationMode === 'manual' ||
    line.startMs !== clip.startMs ||
    line.endMs !== clip.endMs,
  );
}

interface RehearsedTiming {
  startMs: number;
  endMs: number;
  playbackRate: number;
  extensionMs: number;
  conflict?: string;
}

/** Reserve each pause once, in performance order, even if the request is reversed.
 * Unselected dialogue always occupies its original time. */
export function arrangeRetakes(project: Project, rows: readonly RetakeLineInput[], durations?: ReadonlyMap<string, number>,
  original: readonly RetakeLineInput[] = rows) {
  const planned = new Map<string, RehearsedTiming>();
  for (const shotId of new Set(rows.map(r => r.shotId))) {
    const group = rows.filter(r => r.shotId === shotId && !r.target);
    if (!group.length || (!group[0]?.pausePolicy && original.filter(r => r.shotId === shotId && !r.target).length < 2)) continue;
    const shot = project.shots.find(s => s.id === shotId);
    if (!shot || describeScriptLineVoiceTarget(project, shotId).occurrences.length > 1) continue;
    const cuts = project.editorialSequences?.flatMap(seq => seq.occurrences.filter(o => o.shotId === shotId));
    const ordered = shot.dialogues.filter(d => d.endMs > d.startMs).sort((a, b) => a.startMs - b.startMs);
    let occupiedUntil = 0;
    for (const [i, line] of ordered.entries()) {
      const row = group.find(r => r.dialogueId === line.id);
      const clip = shot.audioClips.find(c => c.id === line.audioClipId);
      const natural = row && durations?.get(row.assetId);
      if (!row || !clip || !natural || hasIndependentSubtitle(line, clip) || clip.assetId === row.assetId) {
        occupiedUntil = Math.max(occupiedUntil, line.endMs, clip?.endMs ?? 0);
        continue;
      }
      const next = ordered[i + 1];
      const slot = line.endMs - line.startMs;
      const extra = Math.max(0, natural - slot);
      const nextClip = next && shot.audioClips.find(c => c.id === next.audioClipId);
      const freeUntil = Math.min(next?.startMs ?? shot.durationMs, nextClip?.startMs ?? shot.durationMs,
        next?.subtitleWindow?.startMs ?? shot.durationMs);
      const borrow = row.pausePolicy === 'borrow' ? Math.max(0, freeUntil - line.endMs) : 0;
      const advance = row.pausePolicy === 'tighten' && i > 0
        ? Math.min(extra, Math.max(0, line.startMs - occupiedUntil)) : 0;
      const startMs = line.startMs - advance;
      const fit = planAutoSpeedupForLine({
        naturalDurationMs: natural, slotBudgetMs: slot, availableSlackMs: borrow + advance,
        autoSpeedupDisabled: line.autoSpeedupDisabled || clip.autoSpeedupDisabled, isPunchline: line.isPunchline,
        isThought: line.voiceContext === 'thought', existingPlaybackRate: clip.playbackRate,
        isManualEdited: Boolean(line.voiceSplice || clip.offsetMs || line.autoSpeechDisabled),
      });
      const canExtend = row.allowExtend && !next;
      const rate = !canExtend && fit.kind === 'auto-speedup' ? fit.playbackRate : 1;
      const endMs = startMs + Math.round(natural / rate);
      const extensionMs = canExtend ? Math.max(0, endMs - line.endMs - borrow) : 0;
      let conflict: string | undefined;
      const changed = startMs !== line.startMs || endMs !== line.endMs;
      if (changed && (line.isPunchline || shot.dialogueAnchors?.some(a => a.dialogueId === line.id &&
          (a.edge === 'start' ? startMs !== line.startMs : endMs !== line.endMs)))) {
        conflict = '本句的笑点或表演锚点需要保持原位，请核对时长。';
      } else if (endMs > line.endMs + borrow + extensionMs) {
        conflict = next ? '原时段不足，请确认可借用的停顿或缩短录音。'
          : '原时段不足，请选择借用尾部、收紧前段停顿或确认延镜。';
      } else if (changed) {
        const enters = (a: number, b: number) => (startMs < line.startMs && a < line.startMs && b > startMs) ||
          (endMs > line.endMs && a < endMs && b > line.endMs);
        const crosses = (t: number) => (startMs <= t && t < line.startMs) ||
          (Math.min(line.endMs, endMs) <= t && t < Math.max(line.endMs, endMs));
        const independentVoice = shot.audioClips.some(c => c.id !== clip.id && c.role === 'dialogue' &&
          !planned.has(ordered.find(d => d.audioClipId === c.id)?.id ?? '') && enters(c.startMs, c.endMs));
        if (independentVoice || cuts?.some(c => startMs < c.sourceInMs || endMs > c.sourceOutMs) ||
            startMs < occupiedUntil || (next && endMs > next.startMs) ||
            ordered.some(d => d.id !== line.id && d.subtitleWindow && enters(d.subtitleWindow.startMs, d.subtitleWindow.endMs)) ||
            shot.timelineMarkers?.some(m => crosses(m.timeMs)) ||
            shot.effectCues?.some(c => crosses(c.lastDriverMs) || c.lockedAudioClipIds?.includes(clip.id) ||
              (c.driver.kind === 'dialogue' && c.driver.id === line.id)) ||
            shot.timelineEvents.some(e => (e.type === 'character-action' || e.type === 'expression') &&
              ((e.type === 'character-action' && shot.layers.some(l => l.id === e.layerId && l.locked) && enters(e.startMs, e.endMs)) ||
                crosses(e.startMs) || (e.type === 'character-action' && crosses(e.endMs) && e.endMs !== shot.durationMs)))) {
          conflict = '拟用停顿内已有对白、字幕、表演或节拍标记，请保留原位。';
        }
      }
      planned.set(line.id, { startMs, endMs, playbackRate: rate, extensionMs, conflict });
      occupiedUntil = Math.max(occupiedUntil, conflict ? line.endMs : endMs);
    }
  }
  return planned;
}

function addReaction(
  project: Project,
  shotId: string,
  dialogueId: string,
  cue: RetakeListenerCue,
): Project {
  const shot = project.shots.find((s) => s.id === shotId)!;
  const line = shot.dialogues.find((d) => d.id === dialogueId)!;
  const layer = shot.layers.find((l) => l.id === cue.layerId);
  if (!layer || layer.id === line.speakerLayerId || layer.locked || layer.source.kind !== 'character') {
    throw Error('请选择未锁定的听者出场。');
  }
  const { characterId, expressionId } = layer.source;
  const actor = project.characters.find((c) => c.id === characterId);
  const start = resolveTimelineFrameTime(line.endMs - cue.beforeEndMs, shot.durationMs, project.fps);
  const end = resolveTimelineFrameTime(start + cue.holdMs, shot.durationMs, project.fps);
  const authored = shot.timelineEvents.filter((e) => e.type === 'expression' && e.layerId === layer.id);
  if (
    start < line.startMs ||
    end <= start ||
    end >= shot.durationMs ||
    authored.some((e) => e.startMs >= start && e.startMs <= end)
  ) {
    throw Error('反应越界或碰到已有表情，请换时间。');
  }
  const prior = authored.filter((e) => e.startMs < start).sort((a, b) => b.startMs - a.startMs)[0];
  const restore = prior?.type === 'expression' ? prior.expressionId : expressionId ?? actor?.defaultExpressionId;
  if (!restore) throw Error('听者没有可还原的表情。');
  let next = project;
  for (const [time, id] of [
    [start, cue.expressionId],
    [end, restore],
  ] as const) {
    const eventId = crypto.randomUUID();
    next = upsertExpressionEventAtTime(next, shotId, layer.id, id, time, () => eventId, 'frame');
    next = editDialogueAnchor(next, { shotId, dialogueId, edge: 'end', eventId });
  }
  return next;
}

/**
 * Apply a validated set of lines sequentially in memory. Callers validate via
 * `planRetakeBatch` first so no partial commit occurs when conflicts remain.
 */
function applyValidatedLines(
  base: Project,
  command: RetakeBatchInput,
  checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>,
  steps?: ReadonlyMap<string, RecordingSteps>,
  visiting?: (row: RetakeLineInput) => void,
  original = command.lines,
): RetakeBatchResult {
  const timing = arrangeRetakes(base, command.lines, decoded, original);
  let project = base;
  const dialogue = new DialogueService();
  const lines = new Map<string, RetakeLineReceipt>();
  if (new Set(command.lines.map((row) => row.dialogueId)).size !== command.lines.length) {
    throw Error('需要不同的已配音对白。');
  }
  for (const input of command.lines) {
    const { shotId, dialogueId, text, assetId, headPartIds, listener } = input;
    if (lines.has(dialogueId)) continue;
    visiting?.(input);
    if (input.target?.kind === 'occurrence') {
      const target = input.target;
      const view = occurrenceTakeSource(project, shotId, target);
      const localShot = view.span.shot;
      const group = command.lines.filter(
        (row) =>
          row.target?.kind === 'occurrence' &&
          row.target.sequenceId === target.sequenceId &&
          row.target.occurrenceId === target.occurrenceId,
      );
      const localLines = group.map((row) => {
        visiting?.(row);
        if (row.shotId !== shotId || row.target?.kind !== 'occurrence' || row.target.takeId !== target.takeId) {
          throw Error('同次出场换录须使用同一原演法；请重新预览。');
        }
        const local = localShot.dialogues.find((line) => line.id === row.dialogueId);
        const localClip = localShot.audioClips.find((clip) => clip.id === local?.audioClipId);
        const expectedLen = localClip ? localClip.endMs - localClip.startMs : local ? local.endMs - local.startMs : -1;
        if (
          !local ||
          local.startMs < view.sourceMin ||
          local.endMs > view.sourceMax ||
          decoded?.get(row.assetId) !== expectedLen
        ) {
          throw Error('单次出场换录需要完整落在本次出场内的等长录音；请先核对剪辑时序。');
        }
        return local;
      });
      const result = applyValidatedLines(
        view.source,
        { ...command, lines: group.map((row) => ({ ...row, target: undefined })) },
        checkAsset,
        decoded,
        steps,
        visiting,
      );
      let retainedTarget = target;
      if (result.project !== view.source) {
        const alternate = result.project.shots.find((row) => row.id === shotId)!;
        if (
          alternate.durationMs !== localShot.durationMs ||
          result.receipt.lines.some((receipt) =>
            receipt.changes?.some(
              (change) =>
                change.disposition !== 'fixed' &&
                [change.before, change.after].some(
                  (range) => range && (range.startMs < view.sourceMin || range.endMs > view.sourceMax),
                ),
            ),
          )
        ) {
          throw Error('换录会改变本次出场外的表演或时序；保留原版。');
        }
        assertUnchangedVoiceParticleDependencies(view.source, localShot, alternate);
        const takeId = exclusiveOccurrenceTake(project, view) ?? crypto.randomUUID();
        project = writeOccurrenceTake(project, view, alternate, {
          activeTakeId: view.existing?.activeId ?? crypto.randomUUID(),
          takeId,
          name: '出镜 ' + (view.span.index + 1) + ' · 换录',
        });
        if (command.mode !== 'plan') retainedTarget = { ...target, takeId };
      }
      for (const [index, receipt] of result.receipt.lines.entries()) {
        const local = localLines[index]!;
        lines.set(receipt.dialogueId, {
          ...receipt,
          target: retainedTarget,
          editorialPositionMs: {
            startMs: view.span.startMs + local.startMs - view.span.sourceInMs,
            endMs: view.span.startMs + local.endMs - view.span.sourceInMs,
          },
        });
      }
      continue;
    }

    const scope = describeScriptLineVoiceTarget(project, shotId);
    if (
      (scope.occurrences.length > 1 && input.target?.kind !== 'shared') ||
      scope.occurrences.some((row) => !row.matchesEditing)
    ) {
      throw Error('多次出场须明确选择单次出场或全部同一演法；保留原版。');
    }

    const shot = project.shots.find((s) => s.id === shotId);
    const line = shot?.dialogues.find((d) => d.id === dialogueId);
    const clip = shot?.audioClips.find((a) => a.id === line?.audioClipId);
    if (!shot || !line || !clip) throw Error('需要不同的已配音对白。');
    const ms = decoded?.get(assetId);
    if (!ms || ms <= 0) throw Error('请先解码并试听候选录音。');
    checkAsset(assetId);

    if (line.text === text && clip.assetId === assetId) {
      if (
        headPartIds &&
        (line.speechHeadPartIds?.length !== headPartIds.length ||
          !headPartIds.every((id) => line.speechHeadPartIds?.includes(id)))
      ) {
        throw Error('录音已复用，但头部绑定已变化，请保留现有手改并核对。');
      }
      if (listener) {
        const start = resolveTimelineFrameTime(line.endMs - listener.beforeEndMs, shot.durationMs, project.fps);
        const end = resolveTimelineFrameTime(start + listener.holdMs, shot.durationMs, project.fps);
        const linked = shot.timelineEvents.filter(
          (event) =>
            event.layerId === listener.layerId &&
            shot.dialogueAnchors?.some(
              (a) => a.dialogueId === dialogueId && a.target.kind === 'event' && a.target.eventId === event.id,
            ),
        );
        if (
          start >= end ||
          !linked.some((e) => e.type === 'expression' && e.startMs === start && e.expressionId === listener.expressionId) ||
          !linked.some((e) => e.type === 'expression' && e.startMs === end)
        ) {
          throw Error('录音已复用，但听者反应已变化，请保留现有手改并核对。');
        }
      }
      lines.set(dialogueId, { shotId, dialogueId, assetId, status: 'reused' });
      continue;
    }

    assertShotEditable(project, shotId);
    const speaker = resolveDialogueSpeakerLayer(shot, line);
    if (speaker?.locked) throw Error('说话实例已锁定，保留原口型和配音。');
    if (line.text !== input.expectedText || clip.assetId !== input.expectedAssetId) {
      throw Error('原对白或录音已经修改，保留手改，请重新预览。');
    }
    if (
      clip.assetId === assetId ||
      clip.syncPointSourceMs !== undefined ||
      clip.missingSoundEvent ||
      clip.muted ||
      line.voiceSplice
    ) {
      throw Error('请先核对独立字幕、剪辑或手调声音，保留原有时序。');
    }

    const independentSubtitle = hasIndependentSubtitle(line, clip);
    const oldClipDurationMs = clip.endMs - clip.startMs;
    if (independentSubtitle && ms !== oldClipDurationMs) {
      throw Error('独立字幕对白的非等时换录存在字幕时间冲突，请先核对独立字幕范围。');
    }

    const placement = timing.get(dialogueId);
    if (placement?.conflict) throw Error(placement.conflict);
    const startMs = placement?.startMs ?? clip.startMs;
    const clipEndMs = placement?.endMs ?? clip.startMs + ms;
    if ((scope.occurrences.length > 1 || input.target?.kind === 'shared') && clipEndMs !== clip.endMs) {
      throw Error('共享演法换录须保留出场时序；改时请使用完整换录时间方案。');
    }

    const endMs = independentSubtitle ? line.endMs : clipEndMs;
    const extension = placement?.extensionMs ?? (independentSubtitle ? 0 : Math.max(0, endMs - line.endMs));
    if (extension) {
      if (!input.allowExtend || shot.dialogues.some((d) => d.id !== dialogueId && d.endMs > line.endMs)) {
        throw Error('长录音需要确认延镜或先安排后续对白。');
      }
      const durationMs = shot.durationMs + extension;
      project = new ShotService().setDuration(project, shotId, durationMs);
      project = {
        ...project,
        shots: project.shots.map((s) =>
          s.id !== shotId
            ? s
            : {
                ...s,
                timelineEvents: s.timelineEvents.map((e) =>
                  e.type === 'character-action' &&
                  e.startMs === 0 &&
                  e.endMs === shot.durationMs &&
                  s.layers.some((layer) => layer.id === e.layerId && !layer.locked)
                    ? { ...e, endMs: durationMs }
                    : e,
                ),
              },
        ),
      };
    }

    const manualIdsBefore = collectManualMouthEventIds(shot, line, startMs, clipEndMs);
    project = dialogue.update(project, { shotId, dialogueId, text });
    project = dialogue.bindAudio(project, {
      shotId,
      dialogueId,
      assetId,
      sourceStartMs: 0,
      sourceEndMs: ms,
      recordingStartMs: startMs,
      fitPlaybackRate: placement?.playbackRate,
      durationPolicy: independentSubtitle ? 'keep' : 'adjust',
      preserveClipSettings: true,
      recordingSteps: steps?.get(dialogueId) ?? steps?.get(assetId),
    });

    if (headPartIds) {
      const actor = project.characters.find((c) => c.id === line.characterId);
      if (
        isAutomaticSpeechDisabled(line) ||
        actor?.mode !== 'adaptive-parts' ||
        !line.speakerLayerId ||
        !headPartIds.every((id) => actor.parts.some((p) => p.partId === id))
      ) {
        throw Error('头部选择与当前发言人不符。');
      }
      project = {
        ...project,
        shots: project.shots.map((s) =>
          s.id !== shotId
            ? s
            : {
                ...s,
                dialogues: s.dialogues.map((d) =>
                  d.id !== dialogueId ? d : { ...d, speechHeadPartIds: [...headPartIds] },
                ),
              },
        ),
      };
    }
    if (listener) project = addReaction(project, shotId, dialogueId, listener);
    const after = project.shots.find((s) => s.id === shotId)!;
    const updated = after.dialogues.find((d) => d.id === dialogueId)!;
    const updatedClip = after.audioClips.find((c) => c.id === updated.audioClipId);
    if (
      !updatedClip ||
      updatedClip.startMs !== startMs ||
      updatedClip.endMs !== clipEndMs ||
      updated.startMs !== (independentSubtitle ? line.startMs : startMs) ||
      updated.endMs !== endMs
    ) {
      throw Error('无法保留整句录音。');
    }
    const preservedManualMouthEventIds = manualIdsBefore.filter((id) =>
      after.timelineEvents.some((event) => event.id === id),
    );
    lines.set(dialogueId, {
      shotId,
      dialogueId,
      assetId,
      previousAssetId: clip.assetId,
      durationMs: ms,
      ...(placement && { timing: placement }),
      extension,
      tailMs: after.durationMs - Math.max(endMs, clipEndMs),
      thought: line.voiceContext === 'thought' || !!line.autoSpeechDisabled,
      speakerLayerId: line.speakerLayerId,
      headPartIds,
      listener,
      changes: scriptLineVoiceTimingImpact(base, project, shotId, dialogueId),
      ...(independentSubtitle ? { preservedIndependentSubtitle: true } : {}),
      ...(preservedManualMouthEventIds.length ? { preservedManualMouthEventIds } : {}),
    });
  }

  let shiftMs = 0;
  const shifted = project.shots.flatMap((shot, i) => {
    const offsetMs = shiftMs;
    shiftMs += shot.durationMs - base.shots[i]!.durationMs;
    return offsetMs ? [{ shotId: shot.id, offsetMs }] : [];
  });
  return {
    project,
    receipt: {
      lines: command.lines.map((input) => lines.get(input.dialogueId)!),
      shifted,
      durationDeltaMs: shiftMs,
    },
  };
}

/**
 * Inspect EVERY line of a retake batch in one pass without fail-fast (#2753):
 * - Aggregates ALL determinable conflicts (corrupt/missing audio, locked shot/speaker,
 *   manual closed-mouth stress collisions, subtitle/timing conflicts, stale source).
 * - Preserves non-colliding independent subtitles and valid manual mouth cues.
 * - Keeps valid lines auditionable via read-only `auditionCandidateProject`.
 * - Never auto-partial-commits when any batch conflict remains unresolved.
 */
export function planRetakeBatch(
  base: Project,
  input: RetakeBatchInput,
  checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>,
  steps?: ReadonlyMap<string, RecordingSteps>,
): RetakeBatchPlan {
  const original = input.lines;
  input = selectedRetakeInput(input);
  const timing = arrangeRetakes(base, input.lines, decoded, original);
  const confirmations = input.confirmManualMouthCollisions ?? [];
  const allConflicts: RetakeBatchConflict[] = [];
  const lineReports: RetakeBatchLineReport[] = [];
  const seenDialogueIds = new Set<string>();
  const validLines: RetakeLineInput[] = [];
  const collidingComparisonLines: RetakeLineInput[] = [];

  for (const row of input.lines) {
    const lineConflicts: RetakeBatchConflict[] = [];
    const pushConflict = (
      kind: RetakeBatchConflictKind,
      message: string,
      severity: 'blocker' | 'comparison-required' = 'blocker',
      extra?: { eventId?: string; collision?: RetakeManualMouthCollision },
    ) => {
      const conflict: RetakeBatchConflict = {
        kind,
        severity,
        shotId: row.shotId,
        dialogueId: row.dialogueId,
        assetId: row.assetId,
        message,
        ...(extra?.eventId ? { eventId: extra.eventId } : {}),
        ...(extra?.collision ? { collision: extra.collision } : {}),
      };
      lineConflicts.push(conflict);
      allConflicts.push(conflict);
    };

    if (seenDialogueIds.has(row.dialogueId)) {
      pushConflict('duplicate-dialogue', '批次中重复包含同一条对白。');
      lineReports.push({
        shotId: row.shotId,
        dialogueId: row.dialogueId,
        assetId: row.assetId,
        status: 'conflict',
        auditionable: false,
        preservedIndependentSubtitle: false,
        preservedManualMouthEventIds: [],
        mouthCollisions: [],
        conflicts: lineConflicts,
      });
      continue;
    }
    seenDialogueIds.add(row.dialogueId);

    // Resolve shot/line context (occurrence take or live shot)
    let evalProject = base;
    let shot: Shot | undefined;
    let occurrenceSourceMin = 0;
    let occurrenceSourceMax = Number.POSITIVE_INFINITY;
    if (row.target?.kind === 'occurrence') {
      try {
        const view = occurrenceTakeSource(base, row.shotId, row.target);
        evalProject = view.source;
        shot = view.span.shot;
        occurrenceSourceMin = view.sourceMin;
        occurrenceSourceMax = view.sourceMax;
      } catch (error) {
        pushConflict('scope-conflict', error instanceof Error ? error.message : '单次出场演法不可用。');
      }
    } else {
      const scope = describeScriptLineVoiceTarget(base, row.shotId);
      if (
        (scope.occurrences.length > 1 && row.target?.kind !== 'shared') ||
        scope.occurrences.some((occ) => !occ.matchesEditing)
      ) {
        pushConflict('scope-conflict', '多次出场须明确选择单次出场或全部同一演法；保留原版。');
      }
      shot = base.shots.find((s) => s.id === row.shotId);
    }

    const line = shot?.dialogues.find((d) => d.id === row.dialogueId);
    const clip = shot?.audioClips.find((c) => c.id === line?.audioClipId);
    if (!shot || !line || !clip) {
      pushConflict('missing-dialogue', '找不到目标已配音对白。');
      lineReports.push({
        shotId: row.shotId,
        dialogueId: row.dialogueId,
        assetId: row.assetId,
        status: 'conflict',
        auditionable: false,
        preservedIndependentSubtitle: false,
        preservedManualMouthEventIds: [],
        mouthCollisions: [],
        conflicts: lineConflicts,
      });
      continue;
    }

    // Check playable/corrupt audio without failing fast on other lines
    let audioOk = true;
    try {
      checkAsset(row.assetId);
    } catch (error) {
      audioOk = false;
      pushConflict(
        'corrupt-or-missing-audio',
        error instanceof Error ? error.message : '候选录音不可用或已删除。',
      );
    }
    const ms = decoded?.get(row.assetId);
    if (!ms || !Number.isFinite(ms) || ms <= 0) {
      audioOk = false;
      if (!lineConflicts.some((c) => c.kind === 'corrupt-or-missing-audio')) {
        pushConflict('corrupt-or-missing-audio', '候选录音损坏、缺失或无法解码播放，请先核对录音文件。');
      }
    }

    // Reused idempotent line (exact same text & asset)
    if (audioOk && line.text === row.text && clip.assetId === row.assetId) {
      if (
        row.headPartIds &&
        (line.speechHeadPartIds?.length !== row.headPartIds.length ||
          !row.headPartIds.every((id) => line.speechHeadPartIds?.includes(id)))
      ) {
        pushConflict('performance-conflict', '录音已复用，但头部绑定已变化，请保留现有手改并核对。');
      }
      if (row.listener) {
        const start = resolveTimelineFrameTime(line.endMs - row.listener.beforeEndMs, shot.durationMs, base.fps);
        const end = resolveTimelineFrameTime(start + row.listener.holdMs, shot.durationMs, base.fps);
        const linked = shot.timelineEvents.filter(
          (event) =>
            event.layerId === row.listener!.layerId &&
            shot.dialogueAnchors?.some(
              (a) => a.dialogueId === row.dialogueId && a.target.kind === 'event' && a.target.eventId === event.id,
            ),
        );
        if (
          start >= end ||
          !linked.some((e) => e.type === 'expression' && e.startMs === start && e.expressionId === row.listener!.expressionId) ||
          !linked.some((e) => e.type === 'expression' && e.startMs === end)
        ) {
          pushConflict('performance-conflict', '录音已复用，但听者反应已变化，请保留现有手改并核对。');
        }
      }
      const reusedOk = lineConflicts.length === 0;
      if (reusedOk) validLines.push(row);
      lineReports.push({
        shotId: row.shotId,
        dialogueId: row.dialogueId,
        assetId: row.assetId,
        status: reusedOk ? 'reused' : 'conflict',
        auditionable: reusedOk,
        preservedIndependentSubtitle: hasIndependentSubtitle(line, clip),
        preservedManualMouthEventIds: collectManualMouthEventIds(shot, line, clip.startMs, clip.endMs),
        mouthCollisions: [],
        conflicts: lineConflicts,
      });
      continue;
    }

    // Check shot & speaker lock
    try {
      assertShotEditable(evalProject, row.shotId);
    } catch (error) {
      pushConflict('locked-shot', error instanceof Error ? error.message : '目标镜头已定稿或锁定，不可改写。');
    }
    const speaker = resolveDialogueSpeakerLayer(shot, line);
    if (speaker?.locked) {
      pushConflict('locked-speaker', '说话实例已锁定，保留原口型和配音。');
    }

    // Stale source protection (guards post-rehearsal manual edits!)
    if (line.text !== row.expectedText || clip.assetId !== row.expectedAssetId) {
      pushConflict('stale-source', '原对白或录音已经修改，保留手改，请重新预览。');
    }

    if (
      clip.assetId === row.assetId ||
      clip.syncPointSourceMs !== undefined ||
      clip.missingSoundEvent ||
      clip.muted ||
      line.voiceSplice
    ) {
      pushConflict('unsupported-audio-state', '本句存在同期锚点、静音、局部换录或相同素材，请先核对原声音状态。');
    }

    const independentSubtitle = hasIndependentSubtitle(line, clip);
    const oldClipDurationMs = clip.endMs - clip.startMs;
    const effectiveMs = audioOk && ms ? ms : oldClipDurationMs;
    const placement = timing.get(row.dialogueId);
    const startMs = placement?.startMs ?? clip.startMs;
    const clipEndMs = placement?.endMs ?? clip.startMs + effectiveMs;

    if (audioOk && independentSubtitle && effectiveMs !== oldClipDurationMs) {
      pushConflict(
        'subtitle-collision',
        `独立字幕对白“${line.text}”的新录音时长（${effectiveMs}ms）与原录音（${oldClipDurationMs}ms）不等，存在独立字幕冲突。`,
      );
    }

    if (audioOk && row.target?.kind === 'occurrence') {
      if (
        line.startMs < occurrenceSourceMin ||
        line.endMs > occurrenceSourceMax ||
        effectiveMs !== oldClipDurationMs
      ) {
        pushConflict('timing-conflict', '单次出场换录需要完整落在本次出场内的等长录音；请先核对剪辑时序。');
      }
    } else if (audioOk) {
      const scope = describeScriptLineVoiceTarget(base, row.shotId);
      if ((scope.occurrences.length > 1 || row.target?.kind === 'shared') && clipEndMs !== clip.endMs) {
        pushConflict('timing-conflict', '共享演法换录须保留出场时序；改时请使用完整换录时间方案。');
      }
      const extension = independentSubtitle ? 0 : Math.max(0, line.startMs + effectiveMs - line.endMs);
      if (placement?.conflict) pushConflict('timing-conflict', placement.conflict);
      else if (!placement && extension > 0) {
        if (!row.allowExtend || shot.dialogues.some((d) => d.id !== row.dialogueId && d.endMs > line.endMs)) {
          pushConflict('timing-conflict', '长录音需要确认延镜或先安排后续对白。');
        }
      }
    }

    // Check stepped-speech missing steps if line requires recordingSteps
    const manualClose = manualClosedMouthWindows(evalProject, shot, line, startMs, clipEndMs).length > 0;
    const performance = steps?.get(row.dialogueId) ?? steps?.get(row.assetId);
    const stress = steps?.get('stress:' + row.dialogueId) ??
      (performance?.mode === 'energy' || !performance?.mode ? performance : undefined);
    if (audioOk && !speaker?.locked && ((line.speechSteps && !performance) || (manualClose && !stress))) {
      pushConflict('corrupt-or-missing-audio', '阶梯对白缺少新录音口型分析结果，保留原口型和配音。');
    }

    // Detect ONLY real manual closed-mouth vs new stress collisions
    const manualEventIds = collectManualMouthEventIds(shot, line, startMs, clipEndMs);
    const mouthCollisions = audioOk
      ? detectManualMouthCollisions(evalProject, shot, line, startMs, clipEndMs, stress, placement?.playbackRate)
      : [];
    // A persistent rest cue can cover multiple lines. Each comparison is a separate decision.
    const unresolvedMouthCollisions = mouthCollisions.filter(c =>
      !confirmations.some(item => item.dialogueId === row.dialogueId && item.eventId === c.eventId));
    for (const collision of unresolvedMouthCollisions) {
      pushConflict('manual-mouth-collision', collision.reason, 'comparison-required', {
        eventId: collision.eventId,
        collision,
      });
    }
    const collidingEventIdSet = new Set(mouthCollisions.map((c) => c.eventId));
    const preservedManualMouthEventIds = manualEventIds.filter((id) => !collidingEventIdSet.has(id));

    const onlyMouthCollision =
      lineConflicts.length > 0 && lineConflicts.every((c) => c.kind === 'manual-mouth-collision');
    const isLineValid = lineConflicts.length === 0;
    if (isLineValid) validLines.push(row);
    else if (onlyMouthCollision) collidingComparisonLines.push(row);

    lineReports.push({
      shotId: row.shotId,
      dialogueId: row.dialogueId,
      assetId: row.assetId,
      status: isLineValid ? 'valid' : 'conflict',
      ...(placement && { timing: placement }),
      auditionable: isLineValid,
      preservedIndependentSubtitle: independentSubtitle && !lineConflicts.some((c) => c.kind === 'subtitle-collision'),
      preservedManualMouthEventIds,
      mouthCollisions,
      conflicts: lineConflicts,
    });
  }

  // Normally a single pass. If a late native check (listener, rig, timing)
  // rejects one row, retry only the remaining read-only preview from the same base.
  const rehearse = (rows: RetakeLineInput[], comparison: boolean): RetakeBatchResult | null => {
    const remaining = [...rows];
    while (remaining.length) {
      let current = remaining[0]!;
      try {
        return applyValidatedLines(base, {
          ...input, lines: remaining,
          mode: comparison || allConflicts.length ? 'plan' : input.mode,
        }, checkAsset, decoded, steps, row => { current = row; }, original);
      } catch (error) {
        const { shotId, dialogueId, assetId } = current;
        const conflict: RetakeBatchConflict = {
          kind: 'performance-conflict', severity: 'blocker', shotId, dialogueId, assetId,
          message: error instanceof Error ? error.message : '无法排演该句换录。',
        };
        allConflicts.push(conflict);
        const i = lineReports.findIndex(row => row.dialogueId === dialogueId);
        const report = lineReports[i]!;
        lineReports[i] = { ...report, status: 'conflict', auditionable: false, conflicts: [...report.conflicts, conflict] };
        remaining.splice(remaining.findIndex(row => row.dialogueId === dialogueId), 1);
      }
    }
    return null;
  };
  const rehearsed = rehearse(validLines, false);
  const wholeBatchResult = allConflicts.length === 0 ? rehearsed : null;
  const auditionCandidateProject = rehearsed?.project ?? null;
  const comparisonCandidateProject = rehearse(collidingComparisonLines, true)?.project ?? null;

  return {
    canApplyWholeBatch: allConflicts.length === 0 && wholeBatchResult !== null,
    conflicts: allConflicts,
    lineReports,
    auditionableDialogueIds: lineReports.filter((r) => r.auditionable).map((r) => r.dialogueId),
    auditionCandidateProject,
    comparisonCandidateProject,
    wholeBatchResult,
  };
}

function selectedRetakeInput(input: RetakeBatchInput): RetakeBatchInput {
  if (!input.selectedDialogueIds) return input;
  const selected = new Set(input.selectedDialogueIds);
  if (!selected.size) throw Error('请选择至少一条可采纳的换录对白。');
  const lines = input.lines.filter(row => selected.has(row.dialogueId));
  if (new Set(lines.map(row => row.dialogueId)).size !== selected.size)
    throw Error('选中的换录子集包含不在当前批次中的对白。');
  return { ...input, lines };
}

/**
 * Apply either the whole batch (only when zero conflicts exist) or an
 * explicitly user-selected valid subset (`selectedDialogueIds`). Never
 * auto-partial-commits on unresolved conflicts.
 */
export function applyRetakeBatch(
  base: Project,
  input: RetakeBatchInput,
  checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>,
  steps?: ReadonlyMap<string, RecordingSteps>,
): RetakeBatchResult {
  const plan = planRetakeBatch(base, input, checkAsset, decoded, steps);
  if (!plan.canApplyWholeBatch || !plan.wholeBatchResult) {
    const summary = plan.conflicts.map((c) => c.message).join('；') || '换录批次存在未解决冲突，已保留原稿。';
    throw new RetakeBatchConflictError(
      summary,
      plan.conflicts,
      plan.auditionableDialogueIds,
      plan.lineReports,
    );
  }
  return plan.wholeBatchResult;
}
